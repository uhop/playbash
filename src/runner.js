// src/runner.js — running a playbook or a command on hosts: the children and
// Ctrl-C, the preflight check, a host's command line, and the runs on one
// host and on several with their live views.
//
// A job is {playbook, command, customPath, push, sudoPassword}: a playbook by
// name or by path, or a command. A target is {name, address, isSelf}.

import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {
  accessSync,
  constants,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync
} from 'node:fs';
import {join, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

import {
  COLOR,
  Cleaner,
  Lines,
  Outlet,
  buildStatusLine,
  display,
  finish,
  show,
  showLog,
  stripAnsi,
  truncateStatus
} from './output.js';
import {HostSlot, Rectangle, StatusBoard} from './render.js';
import {
  aggregateEvents,
  formatPlainFanoutReport,
  formatPlainReport,
  eachFailureOnce,
  parseSidecar,
  renderAggregated,
  renderSummary
} from './sidecar.js';
import {
  WRAPPER_STAGED,
  ensureWrapper,
  localRun,
  sshRun,
  stageLibs,
  stageLocalLibs,
  stagePlaybookDir,
  stagePlaybookFiles
} from './staging.js';
import {LOG_DIR, PLAYBOOK_PREFIX, STAGING_DIR} from './paths.js';
import {requirePlaybook} from './playbooks.js';
import {die} from './errors.js';
import {shellQuote, shellQuotePath} from './shell-escape.js';
import {run} from './subprocess.js';

// --- children and signals ---

// Each child leads a process group of its own, out of reach of the terminal's
// Ctrl-C, so a signal to the runner has to be passed on.
//
// Over ssh that is not enough. Killing the client of a ControlMaster
// connection closes one channel, which neither sshd nor the wrapper notices,
// and the playbook runs on (seen on a fleet, 2026-04-11). So the wrapper says
// its PID first, and is killed through a channel of its own.
const ACTIVE_CHILDREN = new Set();
const WRAPPERS = new Map(); // child's pid → {address, pid}
const HOST_INTERRUPTERS = new Map(); // host name → what interruptHost calls

export function registerChild(child) {
  if (!child.pid) return;
  ACTIVE_CHILDREN.add(child);
  child.once('close', () => {
    ACTIVE_CHILDREN.delete(child);
    WRAPPERS.delete(child.pid);
  });
}

// The words that run a command line on a host, or here with no address.
const onHost = (address, line, ...sshOptions) =>
  address ? ['ssh', '-o', 'BatchMode=yes', ...sshOptions, address, '--', line] : ['sh', '-c', line];

function signalGroup(child, sig) {
  try {
    process.kill(-child.pid, sig);
  } catch {
    child.kill(sig);
  }
}

// Run `script` on a host through a channel of its own. Resolves to whether it
// succeeded, within 4 seconds.
async function signalHost(address, script) {
  const [command, ...args] = onHost(address, script, '-o', 'ConnectTimeout=3');
  return (await run(command, args, {timeoutMs: 4000, detached: true})).code === 0;
}

// The wrapper needs a moment after SIGTERM to end its playbook.
const killWrapper = ({address, pid}) =>
  signalHost(
    address,
    `kill -TERM ${pid} 2>/dev/null; sleep 0.5; kill -KILL ${pid} 2>/dev/null; true`
  );

// --- Ctrl-C ---
//
// The first Ctrl-C at a live view interrupts the running section of the host
// on screen. With nothing to interrupt, a second one within
// INTERRUPT_REPEAT_MS, SIGTERM, and SIGHUP cancel everything.
const INTERRUPT_REPEAT_MS = 2000;
const INTERRUPT_LOOKBACK_MS = 1000;
const INTERRUPT_NOTICE_MS = 3000;
const INTERRUPT_HINT = `again within ${INTERRUPT_REPEAT_MS / 1000} s cancels the run`;
let liveDisplay = null; // {finish, interrupt}; interrupt says whether it acted
let lastInterruptAt = -Infinity;

function setLiveDisplay(display) {
  liveDisplay = display;
}

// null when the host is not running, else {delivered}: a promise of whether
// the interrupt reached it, or nothing while its wrapper's PID is unknown.
const interruptHost = hostName => HOST_INTERRUPTERS.get(hostName)?.() ?? null;

function describeInterrupt(hostName, outcome) {
  if (!outcome) return `Ctrl-C: ${hostName} had finished; nothing sent · ${INTERRUPT_HINT}`;
  if (outcome.delivered)
    return `Ctrl-C: sent an interrupt to ${hostName}'s current section · ${INTERRUPT_HINT}`;
  return `Ctrl-C: ${hostName} is still starting; nothing sent · ${INTERRUPT_HINT}`;
}

const undelivered = hostName => `Ctrl-C: the interrupt did not reach ${hostName}`;

let cleaningUp = false;
process.on('SIGINT', () => {
  if (cleaningUp) return;
  const now = Date.now();
  const repeat = now - lastInterruptAt <= INTERRUPT_REPEAT_MS;
  lastInterruptAt = now;
  if (!repeat && liveDisplay?.interrupt?.(now)) return;
  cancelAll('SIGINT');
});
for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => cancelAll(sig));

async function cancelAll(sig) {
  if (cleaningUp) return;
  cleaningUp = true;
  // A message written into a live view shifts the rows it redraws.
  liveDisplay?.finish();
  const wrappers = [...WRAPPERS.values()].filter(({pid}) => pid);
  if (ACTIVE_CHILDREN.size > 0) {
    const remote = wrappers.filter(({address}) => address).length;
    process.stderr.write(
      `\nplaybash: ${sig} received, terminating ${ACTIVE_CHILDREN.size} local` +
        `${remote > 0 ? ` + ${remote} remote` : ''} child(ren)\n`
    );
  }
  for (const child of ACTIVE_CHILDREN) signalGroup(child, 'SIGTERM');
  // A slow network does not hold the exit past its 2 seconds.
  if (wrappers.length > 0)
    await Promise.race([Promise.all(wrappers.map(killWrapper)), sleep(2000)]);
  else await sleep(500);
  process.exit(130);
}

// --- preflight connectivity check ---

const SSH_FAILURES = [
  [/host key verification failed/i, 'host key'],
  [/permission denied/i, 'auth denied'],
  [/connection timed out/i, 'timeout'],
  [/connection refused/i, 'refused'],
  [/no route to host/i, 'no route'],
  [/could not resolve hostname|name or service not known/i, 'unknown host'],
  [/kex_exchange_identification/i, 'connection drop']
];

// The targets that ssh can't reach, as a Map of name → reason.
export async function probeConnectivity(targets) {
  const results = await Promise.all(
    targets.map(({address}) =>
      run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=2', address, '--', 'true'])
    )
  );
  const offline = new Map();
  results.forEach(({code, stderr}, i) => {
    if (code === 0) return;
    const known = SSH_FAILURES.find(([text]) => text.test(stderr));
    offline.set(targets[i].name, known ? known[1] : 'offline');
  });
  return offline;
}

// --- a host's command line ---

// `wrapperPath`, `playbook`, and `libs` come quoted, since a leading `~/` is
// the host's to expand. `exec` leaves no shell between sshd and the wrapper to
// absorb a signal.
//
// `guarded`: a host without the wrapper or the playbook answers as the wrapper
// does for a playbook that isn't there, and gets this machine's copy (runAttempts).
function commandLine({command, hostName, reportPath, size, words}) {
  const {wrapperPath, playbook, libs, guarded} = words;
  const needs = command ? `[ -f ${wrapperPath} ]` : `[ -f ${wrapperPath} ] && [ -x ${playbook} ]`;
  return [
    ...(guarded ? [`${needs} || { echo __playbash_wrap_noexec; exit 127; };`] : []),
    ...(command
      ? []
      : [
          `PLAYBASH_REPORT=${reportPath}`,
          `PLAYBASH_HOST=${shellQuote(hostName)}`,
          `PLAYBASH_LIBS=${libs}`
        ]),
    `COLUMNS=${size.cols} LINES=${size.rows} exec python3 -u ${wrapperPath}`,
    command ? `bash -c ${shellQuote(command)}` : playbook
  ].join(' ');
}

// The wrapper's first line: its PID, or that the playbook isn't there.
const FIRST_LINE_RE = /^__playbash_wrap_(?:pid (\d+)|noexec)\r?\n$/;

// --- waiting for input ---
//
// A playbook can wait for input it can't get, most often a password. A known
// prompt stops the host, and so does silence past PLAYBASH_STDIN_WATCH_TIMEOUT,
// when that is set. Playbook steps are idempotent by contract, so a stopped run
// needs no cleanup.

// Prompts of sudo, opendoas, and of su, ssh, and the like. --sudo answers them.
const PASSWORD_PROMPT_RE =
  /\[sudo[^\]]*\]\s*[Pp]assword|^doas\s*\([^)]*\)\s*password|^Password:\s*$/gm;
const STDIN_PROMPT_RE = new RegExp(
  `${PASSWORD_PROMPT_RE.source}|Sorry, try again|sudo: a terminal is required`,
  'm'
);
// How sudo, sudo-rs, and doas refuse a password.
const REFUSED_RE =
  /^(?:Sorry, try again|(?:sudo|doas)\S*: .*(?:authentication failed|incorrect \w+ attempt))/im;
const RECENT_MAX = 4096; // characters of output searched for a prompt
const KILL_GRACE_MS = 5000;
const TAIL_MAX_LINES = 3; // last non-blank lines kept for a failure
const SECTION_MAX_LINES = 2; // the same for each failed section
const FAILED_SECTIONS_MAX = 100; // past these, a failed section shows no lines

// Why the runner stopped a host: its status word, and the event that says so.
const NEEDS_SUDO = {
  word: 'needs sudo',
  kind: 'needs-sudo',
  msg: 'playbook prompted for password'
};
const WRONG_PASSWORD = {
  word: 'wrong password',
  kind: 'wrong-password',
  msg: 'sudo password rejected'
};
const silentFor = ms => ({
  word: 'stuck (idle)',
  kind: 'stuck-idle',
  msg: `no output for ${Math.round(ms / 1000)}s`
});

// No limit unless set, since a backup or a build can be silent for any time.
function silenceLimitMs() {
  const raw = process.env.PLAYBASH_STDIN_WATCH_TIMEOUT || '0';
  if (!/^\d+$/.test(raw)) die('PLAYBASH_STDIN_WATCH_TIMEOUT must be a whole number of seconds');
  return raw * 1000;
}

// --- one attempt on one host ---

// Runs an attempt, logs its output, passes it cleaned to `onChunk`, and reads
// its events when it ends. Prints nothing of its own. Throws when the child
// can't start.
async function runHost({label, hostName, makeChild, getSidecarText, onChunk, sudoPassword}) {
  const size = {cols: display.columns || 80, rows: display.rows || 24};
  const logDir = join(LOG_DIR, hostName, label);
  mkdirSync(logDir, {recursive: true});
  let logPath = join(logDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
  const log = createWriteStream(logPath);
  const start = Date.now();

  const silenceMs = silenceLimitMs();
  let stopped = null; // why the runner stopped the host
  let recent = '';
  let lastChunkAt = Date.now();
  let paused = false; // while our own reader is behind
  let idleTimer = null;
  let killTimer = null;

  const tail = [];
  let sectionTail = [];
  const keep = (lines, line, max) => {
    lines.push(line);
    if (lines.length > max) lines.shift();
  };
  const keepTail = text => {
    const line = text.trim();
    if (!line) return;
    keep(tail, line, TAIL_MAX_LINES);
    keep(sectionTail, line, SECTION_MAX_LINES);
  };
  const tails = [new Lines(keepTail), new Lines(keepTail)];

  // Section name → its last lines, set when the helper marks its failure.
  const failedSections = new Map();
  const takeMark = mark => {
    tails[0].end();
    const failed = mark.match(/^failed;(.*)$/s);
    if (failed && failedSections.size < FAILED_SECTIONS_MAX) {
      failedSections.set(failed[1], [...new Set(sectionTail)]);
    }
    sectionTail = [];
  };

  let notThere = false;
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      const child = makeChild(size);
      registerChild(child);

      const stop = reason => {
        if (stopped) return;
        stopped = reason;
        signalGroup(child, 'SIGTERM');
        const wrapper = WRAPPERS.get(child.pid);
        if (wrapper?.pid) void killWrapper(wrapper);
        // An ssh master can keep a dead client's pipes open, and with them the
        // 'close' event.
        for (const stream of child.stdio) stream?.destroy();
        killTimer = setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS);
      };

      HOST_INTERRUPTERS.set(hostName, () => {
        const {address, pid} = WRAPPERS.get(child.pid) ?? {};
        return pid ? {delivered: signalHost(address, `kill -USR1 ${pid}`)} : {};
      });

      if (silenceMs > 0) {
        const pollMs = Math.max(1000, Math.min(5000, Math.floor(silenceMs / 2)));
        idleTimer = setInterval(() => {
          if (!paused && Date.now() - lastChunkAt > silenceMs) stop(silentFor(silenceMs));
        }, pollMs);
      }

      // The playbook may end before its answer arrives.
      child.stdin?.on('error', () => {});
      let answered = false;
      const watchForPrompt = text => {
        recent = (recent + text).slice(-RECENT_MAX);
        if (stopped) return;
        if (!sudoPassword) {
          if (STDIN_PROMPT_RE.test(recent)) stop(NEEDS_SUDO);
          return;
        }
        // Before the prompts: a refusal comes with the next one.
        if (answered && REFUSED_RE.test(recent)) {
          stop(WRONG_PASSWORD);
          return;
        }
        const prompt = [...recent.matchAll(PASSWORD_PROMPT_RE)].at(-1);
        if (!prompt) return;
        recent = recent.slice(prompt.index + prompt[0].length);
        answered = true;
        // The wrapper passes it on only to a program that hides it.
        child.stdin.write(`${sudoPassword}\n`);
      };

      // Takes the wrapper's first line out of the output. A host's shell can
      // print something before it, and then it is output like the rest.
      let head = Buffer.alloc(0);
      const afterFirstLine = chunk => {
        if (!head) return chunk;
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf(0x0a) + 1;
        if (end === 0) return null;
        const first = head.toString('latin1', 0, end).match(FIRST_LINE_RE);
        const rest = first ? head.subarray(end) : head;
        head = null;
        if (first?.[1]) WRAPPERS.get(child.pid).pid = Number(first[1]);
        else if (first) notThere = true;
        return rest;
      };

      // The log gets the bytes, the tail and the prompt watch the bare text.
      // Returns the text to show.
      const take = (chunk, cleaner, lines) => {
        log.write(chunk);
        lastChunkAt = Date.now();
        let text = '';
        cleaner.parts(chunk).forEach((part, i) => {
          if (i % 2) return takeMark(part);
          text += part;
          lines.feed(stripAnsi(part));
        });
        watchForPrompt(stripAnsi(text));
        return text;
      };
      const outCleaner = new Cleaner();
      child.stdout.on('data', chunk => {
        const output = afterFirstLine(chunk);
        if (!output?.length) return;
        const room = onChunk(take(output, outCleaner, tails[0]));
        if (!room) return;
        paused = true;
        child.stdout.pause();
        room.then(() => {
          paused = false;
          lastChunkAt = Date.now();
          child.stdout.resume();
        });
      });
      // Not shown live: what ssh or the host's shell says, since the wrapper
      // joins the playbook's two streams.
      const errCleaner = new Cleaner(false);
      child.stderr.on('data', chunk => take(chunk, errCleaner, tails[1]));
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({code, signal}));
    });
  } catch (err) {
    throw new Error(`failed to spawn for ${hostName}: ${err.message}`);
  } finally {
    HOST_INTERRUPTERS.delete(hostName);
    clearInterval(idleTimer);
    clearTimeout(killTimer);
    await new Promise(resolve => log.end(resolve));
  }
  for (const lines of tails) lines.end();

  let events = [];
  let explained = false;
  if (notThere) {
    unlinkSync(logPath); // nothing ran, so it is empty
    logPath = '';
  } else {
    try {
      const text = await getSidecarText();
      ({events, explained} = eachFailureOnce(parseSidecar(text, hostName), failedSections));
    } catch (err) {
      process.stderr.write(`playbash: failed to fetch sidecar for ${hostName}: ${err.message}\n`);
    }
  }
  if (stopped) events.push({level: 'action', kind: stopped.kind, msg: stopped.msg});

  const {code, signal} = result;
  let statusWord = signal ? `signal ${signal}` : `exit ${code}`;
  if (stopped) statusWord = stopped.word;
  // runAttempts pushes this machine's copy on this answer, so one that stands
  // is about a copy just staged.
  if (notThere) statusWord = 'not executable there';

  return {
    ok: !notThere && !stopped && code === 0,
    code,
    statusWord,
    notThere,
    events,
    logPath,
    elapsedMs: Date.now() - start,
    tail: explained ? [] : tail
  };
}

// --- what runs on a target ---

export const forHost = (template, hostName) => template.replaceAll('{host}', () => hostName);

// 'file' or 'dir'. Throws for a path that can't run as a playbook. A file needs
// no exec bit, since its staged copy gets one; a folder's main.sh does, so that
// it also runs by hand.
export function validateCustomPlaybookPath(path) {
  if (!existsSync(path)) throw new Error(`script not found: ${path}`);
  const stats = statSync(path);
  if (stats.isFile()) return 'file';
  if (!stats.isDirectory()) throw new Error(`${path} is not a regular file or directory`);
  const entry = join(path, 'main.sh');
  if (!existsSync(entry)) throw new Error(`directory playbook ${path} has no main.sh entry point`);
  const entryStats = statSync(entry);
  if (!entryStats.isFile()) throw new Error(`${entry} is not a regular file`);
  if ((entryStats.mode & 0o111) === 0) {
    throw new Error(`${entry} must be executable (run: chmod +x ${entry})`);
  }
  return 'dir';
}

// The words of a host's command line, after staging what it runs. `inPlace`
// runs the host's own playbook; without it, this machine's copy goes there.
async function prepareRemoteJob({playbook, command, customPath}, {name, address}, inPlace) {
  const words = {wrapperPath: WRAPPER_STAGED, libs: STAGING_DIR, guarded: inPlace};
  if (command) {
    await ensureWrapper(address, name, {force: !inPlace});
    return words;
  }
  if (inPlace) {
    await stageLibs(address, name);
    return {...words, playbook: shellQuotePath(`~/.local/bin/${PLAYBOOK_PREFIX}${playbook}`)};
  }
  const path = customPath && forHost(customPath, name);
  const staged =
    path && validateCustomPlaybookPath(path) === 'dir'
      ? await stagePlaybookDir(address, name, path)
      : await stagePlaybookFiles(address, name, playbook, path);
  return {...words, playbook: shellQuotePath(`${STAGING_DIR}/${staged}`)};
}

// A path runs in place, absolute so a directory's main.sh finds its
// siblings through $0; a file without its exec bit runs by its #! line, as
// the executable copy on a remote host does.
function localPlaybookCommand({playbook, customPath}, hostName) {
  if (!customPath) return [requirePlaybook(playbook)];
  const path = resolve(forHost(customPath, hostName));
  if (validateCustomPlaybookPath(path) === 'dir') return [join(path, 'main.sh')];
  try {
    accessSync(path, constants.X_OK);
    return [path];
  } catch {
    const line = readFileSync(path, 'utf8').split(/\r?\n/, 1)[0];
    if (!line.startsWith('#!')) {
      throw new Error(`${path} is not executable and has no #! line`);
    }
    return [...line.slice(2).trim().split(/\s+/), path];
  }
}

function prepareLocalJob(job, {name}) {
  const words = job.command ? [] : localPlaybookCommand(job, name);
  const libs = stageLocalLibs();
  return {
    wrapperPath: shellQuote(join(libs, 'playbash-wrap.py')),
    playbook: words.map(shellQuote).join(' '),
    libs: shellQuote(libs)
  };
}

// One attempt: what starts its child, and what reads and removes the events
// file it writes, at a path of its own.
function attemptOf({command, sudoPassword}, {name, address, isSelf}, words) {
  const host = isSelf ? null : address;
  const reportPath = `/tmp/playbash-report-${randomBytes(8).toString('hex')}.jsonl`;
  const readReport = `cat ${reportPath} 2>/dev/null; rm -f ${reportPath}`;
  return {
    makeChild(size) {
      const line = commandLine({command, hostName: name, reportPath, size, words});
      const [program, ...args] = onHost(host, line);
      const child = spawn(program, args, {
        stdio: [sudoPassword ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: true,
        // sshd passes no TERM, so neither does @self
        env: isSelf ? {...process.env, TERM: undefined} : process.env
      });
      if (child.pid) WRAPPERS.set(child.pid, {address: host, pid: null});
      return child;
    },
    async getSidecarText() {
      if (command) return '';
      return (await (isSelf ? localRun(readReport) : sshRun(address, readReport))).stdout;
    }
  };
}

// The attempts for a target: `first`, and `push`, which stages and returns a
// second one for a host that answers that it lacks the first one's files.
async function attemptsFor(job, target) {
  if (target.isSelf) return {first: attemptOf(job, target, prepareLocalJob(job, target))};
  const attempt = async inPlace =>
    attemptOf(job, target, await prepareRemoteJob(job, target, inPlace));
  if (job.push) return {first: await attempt(false)};
  return {first: await attempt(true), push: () => attempt(false)};
}

// A push that fails is that host's failure.
async function runAttempts({first, push}, runOne) {
  const summary = await runOne(first);
  if (!summary.notThere || !push || cleaningUp) return summary;
  const label = '(pushed)';
  let second;
  try {
    second = await push();
  } catch (err) {
    return {
      ok: false,
      code: 1,
      statusWord: truncateStatus(err.message),
      events: [],
      logPath: '',
      elapsedMs: summary.elapsedMs,
      tail: [],
      label
    };
  }
  return {...(await runOne(second)), label};
}

// --- one target ---

// Runs the job, shows its output and summary, and exits with its exit code.
export async function runSingle(job, target, {rectHeight, verbose, report}) {
  const {sudoPassword} = job;
  const hostName = target.name;
  const playbook = job.playbook || 'exec';
  let attempts;
  try {
    attempts = await attemptsFor(job, target);
  } catch (err) {
    die(err.message);
  }

  const rect = new Rectangle(rectHeight);
  rect.start();
  let live = true;
  const endLive = () => {
    live = false;
    rect.finish();
  };
  const note = text => {
    if (!live) return;
    if (rect.active) rect.feed(`\n${COLOR.magenta}${text}${COLOR.reset}\n`);
    else show(`${text}\n`);
  };
  const interrupt = () => {
    const outcome = interruptHost(hostName);
    if (!outcome) return false;
    note(describeInterrupt(hostName, outcome));
    outcome.delivered?.then(ok => ok || note(undelivered(hostName)));
    return true;
  };
  setLiveDisplay({finish: endLive, interrupt: display.isTTY ? interrupt : null});

  display.once('error', () => {
    if (live && process.stderr.isTTY) {
      process.stderr.write('playbash: the reader quit; the run goes on, and Ctrl-C cancels it\n');
    }
  });

  const outlet = new Outlet();
  const onChunk = text => (rect.active ? rect.feed(text) : outlet.feed(text));
  let summary;
  try {
    summary = await runAttempts(attempts, attempt =>
      runHost({label: playbook, hostName, ...attempt, sudoPassword, onChunk})
    );
  } catch (err) {
    endLive();
    die(err.message, 1);
  }
  setLiveDisplay(null);
  endLive();
  outlet.end();

  const {ok, code, statusWord, events, logPath, elapsedMs, tail} = summary;
  show(
    buildStatusLine({
      ok,
      hostName,
      playbook,
      label: summary.label ?? (target.isSelf ? '(local)' : null),
      status: statusWord,
      elapsed: (elapsedMs / 1000).toFixed(1)
    }) + '\n'
  );
  renderSummary(events, {verbose});
  if (!ok) {
    renderFailureTail(tail);
    showWayToLog(hostName, playbook, logPath);
  }
  if (report) {
    process.stdout.write(
      formatPlainReport({hostName, playbook, ok, statusWord, events, logPath, elapsedMs})
    );
  }

  // cancelAll exits by itself, once its kills have had their time.
  if (!cleaningUp) await finish(ok ? 0 : code || 1);
}

// The last lines of a failed run, unless its failed sections show theirs.
function renderFailureTail(tail) {
  const indent = '  … ';
  const max = Math.max(20, (display.columns || 80) - indent.length);
  for (const line of tail) {
    const shown = line.length > max ? line.slice(0, max - 1) + '…' : line;
    show(`${COLOR.dim}${indent}${shown}${COLOR.reset}\n`);
  }
}

// The command opens the latest log of its kind, so the path stays right after
// a rerun. A failed push ran nothing and has none.
function showWayToLog(hostName, playbook, logPath) {
  if (!logPath) return;
  show(`  ${COLOR.dim}↳ playbash log ${hostName} ${playbook}\n    ${logPath}${COLOR.reset}\n`);
}

// --- several targets ---

// Runs `runTarget` for each target on the status board, `parallelLimit` at a
// time or all at once, and returns the slots with what it resolved to.
async function runOnBoard(
  {targets, offline, parallelLimit},
  {label, rectHeight, interruptible},
  runTarget
) {
  const slots = targets.map(({name}) => new HostSlot(name, rectHeight));
  const board = new StatusBoard(slots, {playbook: label, rectHeight});
  board.start();

  const interrupt = at => {
    const name = board.focusAt(at - INTERRUPT_LOOKBACK_MS);
    if (!name) return false;
    const outcome = interruptHost(name);
    if (outcome?.delivered) board.pinFocus(name, INTERRUPT_NOTICE_MS);
    board.note(describeInterrupt(name, outcome), INTERRUPT_NOTICE_MS);
    outcome?.delivered?.then(ok => ok || board.note(undelivered(name), INTERRUPT_NOTICE_MS));
    return true;
  };
  setLiveDisplay({
    finish: () => board.finish(),
    interrupt: interruptible && board.active ? interrupt : null
  });

  const queue = targets.values();
  const worker = async () => {
    for (const target of queue) {
      const {name} = target;
      if (offline.has(name)) {
        board.hostFinished(name, {ok: false, statusWord: offline.get(name), isOffline: true});
        continue;
      }
      board.hostStarted(name);
      board.hostFinished(name, await runTarget(target, board));
    }
  };
  const workers = Math.min(parallelLimit || Infinity, targets.length);
  await Promise.all(Array.from({length: workers}, worker));

  setLiveDisplay(null);
  board.finish();
  return slots;
}

export async function runFanout(job, validated, {rectHeight, verbose, report}) {
  const {command, customPath, sudoPassword} = job;
  const label = job.playbook || 'exec';

  const runTarget = async (target, board) => {
    const {name} = target;
    // Not every host has a path of its own for a templated one.
    if (customPath && !existsSync(forHost(customPath, name))) {
      return {ok: true, statusWord: 'skipped'};
    }
    let attempts;
    try {
      attempts = await attemptsFor(job, target);
    } catch (err) {
      const noScript = target.isSelf && !customPath;
      return {ok: false, statusWord: noScript ? 'no script' : truncateStatus(err.message)};
    }
    const onChunk = text => board.hostChunk(name, text);
    try {
      return await runAttempts(attempts, attempt =>
        runHost({label, hostName: name, ...attempt, sudoPassword, onChunk})
      );
    } catch (err) {
      process.stderr.write(`playbash: ${name}: ${err.message}\n`);
      return {ok: false, statusWord: 'spawn err'};
    }
  };

  const slots = await runOnBoard(validated, {label, rectHeight, interruptible: true}, runTarget);
  await endFanout(slots, {label, verbose, report, showOutput: Boolean(command)});
}

// put's and get's way to several targets. `transfer` does one and returns
// what to say about it.
export async function runTransfers(label, validated, transfer) {
  const runTarget = async target => {
    const start = Date.now();
    const outcome = await transfer(target).then(
      message => ({ok: true, message}),
      err => ({ok: false, statusWord: truncateStatus(err.message), message: err.message})
    );
    return {...outcome, elapsedMs: Date.now() - start};
  };
  const slots = await runOnBoard(validated, {label, rectHeight: 0}, runTarget);
  await endFanout(slots, {label, showOutput: true});
}

// The summary of every host in the order of the targets, the totals, and the
// events several hosts share. Exits 1 when a host failed. `showOutput` prints
// each host's log, or a transfer's message, in place of its events.
async function endFanout(slots, {label, verbose, report, showOutput}) {
  const counts = {ok: 0, failed: 0, skipped: 0, offline: 0};
  for (const slot of slots) {
    const ok = slot.state === 'ok';
    const ran = !slot.isOffline && slot.statusWord !== 'skipped';
    if (slot.isOffline) ++counts.offline;
    else if (!ran) ++counts.skipped;
    else ++counts[ok ? 'ok' : 'failed'];
    show(
      buildStatusLine({
        ok,
        hostName: slot.name,
        playbook: label,
        label: slot.label,
        status: slot.statusWord,
        elapsed: (slot.elapsedMs / 1000).toFixed(1)
      }) + '\n'
    );
    if (showOutput) {
      if (slot.message) {
        for (const line of slot.message.split(/\r?\n/)) show(`  ${line}\n`);
      }
      if (slot.logPath) await showLog(slot.logPath, '  ');
    } else {
      renderSummary(slot.events, {verbose});
      if (!ok) renderFailureTail(slot.tail);
    }
    if (!ok && ran) showWayToLog(slot.name, label, slot.logPath);
  }

  const first = slots.find(s => !s.isOffline && s.statusWord !== 'skipped');
  const elapsed = first ? ((Date.now() - first.startedAt) / 1000).toFixed(1) : '0.0';
  const {bold, red, dim, reset} = COLOR;
  const totals = [];
  if (counts.ok > 0) totals.push(`${counts.ok} ok`);
  if (counts.failed > 0) totals.push(`${bold}${red}${counts.failed} failed${reset}`);
  if (counts.skipped > 0) totals.push(`${dim}${counts.skipped} skipped${reset}`);
  if (counts.offline > 0) totals.push(`${dim}${counts.offline} offline${reset}`);
  show(`\n${dim}done in ${elapsed}s${reset} · ${totals.join(', ')}\n`);

  renderAggregated(aggregateEvents(slots));
  if (report) process.stdout.write(formatPlainFanoutReport(slots, {playbook: label}));

  if (!cleaningUp) await finish(counts.failed > 0 ? 1 : 0);
}
