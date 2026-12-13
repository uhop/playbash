// src/staging.js — file staging into ~/.cache/playbash-staging on a host.
//
// Every run stages the package's PTY wrapper and helper library there, so a
// playbook sources its helper via PLAYBASH_LIBS=<staging>, and a hand run
// finds it at the same default path on any host playbash has reached. A
// remote SHA-256 probe (one ssh round trip) decides what to upload: the
// remote is the source of truth, so deleted, changed, or older copies are
// re-uploaded. `exec` needs only the wrapper and stages it through a local
// cache under ~/.cache/playbash/staging/<hostName>.json, keyed by the
// wrapper's SHA-256, with no probe; its command line checks the file exists,
// and the runner stages it again when a host has lost it.
//
// A playbook pushed to a host goes to the same folder in one of two shapes:
// a single file (uploaded as STAGING_DIR/<filename>), and a directory tree
// (tar'd and extracted into STAGING_DIR/<dirname>/, with main.sh as the
// entry point). Directory playbooks always re-tar the whole tree.

import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename as pathBasename, join} from 'node:path';
import {spawn} from 'node:child_process';
import {pipeline} from 'node:stream/promises';
import {promisify} from 'node:util';
import {createZstdCompress, zstdCompress} from 'node:zlib';

import {HELPER_LIB, PKG_LIB, PTY_WRAPPER, STAGING_DIR, STAGING_DIR_LOCAL} from './paths.js';
import {requirePlaybook} from './playbooks.js';
import {plainText} from './output.js';
import {registerChild} from './runner.js';
import {shellQuote} from './shell-escape.js';
import {hostHasZstd} from './capabilities.js';

export const WRAPPER_STAGED = `${STAGING_DIR}/playbash-wrap.py`;
const CACHE_DIR = join(homedir(), '.cache', 'playbash', 'staging');

// Directory playbook names go into shell command lines (rm -rf, mkdir, tar
// extract). Restrict to a safe character set, and reserve names that would
// collide with the staged libraries at the staging root.
const SAFE_DIR_NAME_RE = /^[a-zA-Z0-9._-]+$/;
// The package's files every run stages at the staging root, side by side.
const LIB_FILES = [
  {name: 'playbash-wrap.py', path: PTY_WRAPPER, executable: true},
  {name: 'playbash.sh', path: HELPER_LIB, executable: false},
  {name: 'playbash-pkg.sh', path: PKG_LIB, executable: false}
];
const RESERVED_DIR_NAMES = new Set(LIB_FILES.map(f => f.name));

// --- ssh helpers ---

// Run a command on a remote host via ssh with BatchMode=yes. Resolves
// {code, stdout, stderr}. Options:
//   head   — Buffer or string for stdin, before `input`
//   input  — stream stages that end in the command's stdin
//   output — stream stages its stdout goes to; `stdout` is then empty
// Rejects when a stage fails here: a local file, a local tar, a full disk.
//
// Detached: a single Ctrl-C interrupts one host, and the terminal sends it
// to the runner's whole process group, so an ssh left in that group
// (another host's staging or sidecar fetch) would die with it.
export function sshRun(address, remoteCmd, options) {
  return runChild('ssh', ['-o', 'BatchMode=yes', address, '--', remoteCmd], {
    ...options,
    detached: true
  });
}

// sshRun's counterpart for this machine: the same command through a local sh.
// Only put and get use it, where any Ctrl-C cancels everything.
export function localRun(cmd, options) {
  return runChild('sh', ['-c', cmd], options);
}

async function runChild(command, args, {head, input, output, detached = false} = {}) {
  const proc = spawn(command, args, {
    stdio: [head != null || input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    detached
  });
  // Registered so that cancelling everything kills it, detached or not.
  registerChild(proc);
  const ended = ending(proc);

  const chunks = [];
  let fed = null;
  let taken = null;
  if (output) taken = settle(pipeline(proc.stdout, ...output), () => !proc.stdout.readableEnded);
  else proc.stdout.on('data', c => chunks.push(c));
  if (proc.stdin) {
    proc.stdin.on('error', () => {}); // a command that stopped reading says why itself
    if (head != null) proc.stdin.write(head);
    if (input) fed = settle(pipeline(...input, proc.stdin));
    else proc.stdin.end();
  }

  const {code, stderr} = await ended;
  const sent = await fed;
  if (sent && !READER_GONE.has(sent.err.code)) throw sent.err;
  const got = await taken;
  // A command that failed explains an output that ended too soon.
  if (got && (got.early || code === 0)) throw got.err;
  return {code, stdout: Buffer.concat(chunks).toString(), stderr};
}

const READER_GONE = new Set(['EPIPE', 'ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE']);

// null when the pipeline finished, else its error and whether `isEarly` held then.
const settle = (flow, isEarly) =>
  flow.then(
    () => null,
    err => ({err, early: isEarly?.()})
  );

const STDERR_MAX = 65536;

// How a child ends: {code, stderr}. Reads stderr as it comes, since a child
// whose pipe is full stops, and keeps its first STDERR_MAX characters.
function ending(proc) {
  let stderr = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', c => (stderr += c.slice(0, STDERR_MAX - stderr.length)));
  const ended = new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', code => resolve({code, stderr: stderr.trim()}));
  });
  ended.catch(() => {}); // a caller that failed first never awaits it
  return ended;
}

// A failed command in its own words: the first lines, with no escapes, since a
// host's text goes to the operator's terminal.
export function failureText({code, stderr}) {
  if (!stderr) return code === null ? 'ended by a signal' : `exit ${code}`;
  const lines = plainText(stderr).split(/\r?\n/);
  return (lines.length > 10 ? [...lines.slice(0, 9), '…'] : lines).join('\n');
}

function fileSha(content) {
  return createHash('sha256').update(content).digest('hex');
}

// SHA-256 of the local wrapper, memoized for the process lifetime.
let _sha = null;
function wrapperSha() {
  if (_sha) return _sha;
  _sha = fileSha(readFileSync(PTY_WRAPPER));
  return _sha;
}

function loadCache(hostName) {
  try {
    return JSON.parse(readFileSync(join(CACHE_DIR, `${hostName}.json`), 'utf8'));
  } catch {
    return null;
  }
}

function saveCache(hostName, entry) {
  mkdirSync(CACHE_DIR, {recursive: true});
  writeFileSync(join(CACHE_DIR, `${hostName}.json`), JSON.stringify(entry) + '\n');
}

// The remote command that writes its stdin to STAGING_DIR/<qName>, a name
// already shell-quoted. Through a temporary file and a rename, so a run that
// starts meanwhile, from this machine or another, never reads half a file.
// STAGING_DIR starts with `~` and stays unquoted so the remote shell expands it.
function receiveCommand(qName, compress, executable) {
  const tmp = `${STAGING_DIR}/.${qName}.$$`;
  const steps = [
    `${compress ? 'zstd -d' : 'cat'} > ${tmp}`,
    ...(executable ? [`chmod +x ${tmp}`] : []),
    `mv -f ${tmp} ${STAGING_DIR}/${qName}`
  ];
  return `mkdir -p ${STAGING_DIR} && { ${steps.join(' && ')}; } || { rm -f ${tmp}; exit 1; }`;
}

// Push the local wrapper to the remote staging directory. Throws on failure.
async function stageWrapper(address, hostName) {
  const content = readFileSync(PTY_WRAPPER);
  const compress = await hostHasZstd(address, hostName);
  const head = compress ? await compressBuffer(content) : content;
  const r = await sshRun(address, receiveCommand('playbash-wrap.py', compress, true), {head});
  if (r.code !== 0) throw new Error(`failed to stage wrapper on ${hostName}: ${failureText(r)}`);
}

// Probe the remote staging dir for existing files and their SHA-256 hashes.
// Returns a Map<filename, {sha, executable}>. Uses a Python one-liner (Python 3.3+
// is already a hard requirement for the PTY wrapper).
//
// Takes plain filenames (not full paths) so this function owns the
// STAGING_DIR-prefix construction and the shell-quoting of the untrusted
// basename component. Library files (playbash-wrap.py, playbash.sh) and
// validated playbook names are safe; single-file custom playbooks upstream
// come from pathBasename of operator input and may contain spaces or
// metacharacters — shellQuote handles them.
async function probeRemoteShas(address, fileNames) {
  const pyScript = [
    'import hashlib,os,sys',
    'for f in sys.argv[1:]:',
    ' try:print(hashlib.sha256(open(f,"rb").read()).hexdigest(),"-x"[os.access(f,os.X_OK)],f.rsplit("/",1)[-1])',
    ' except:pass'
  ].join('\n');
  const quoted = fileNames.map(n => `${STAGING_DIR}/${shellQuote(n)}`).join(' ');
  const r = await sshRun(address, `python3 -c '${pyScript}' ${quoted}`);
  const shas = new Map();
  if (r.code === 0) {
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^(\w+) ([-x]) (.+)$/.exec(line);
      if (m) shas.set(m[3], {sha: m[1], executable: m[2] === 'x'});
    }
  }
  return shas;
}

// Probe + upload a list of files into STAGING_DIR. Each file is `{name,
// content, sha, executable}`. One SSH round trip hashes the existing remote
// copies; only mismatched or missing files are re-uploaded (parallel
// `cat | ssh` calls, one per file). No local cache — the remote is the
// source of truth, so deleted or corrupted files are re-uploaded next run.
async function uploadStagedFiles(address, hostName, files) {
  const remoteShas = await probeRemoteShas(
    address,
    files.map(f => f.name)
  );
  const needed = files.filter(f => {
    const there = remoteShas.get(f.name);
    return there?.sha !== f.sha || (f.executable && !there.executable);
  });
  if (needed.length === 0) return;

  // Decide compression once per batch. `hostHasZstd` reads the per-host
  // cache (or probes once + writes), so parallel uploads below share the
  // same answer without racing on the probe.
  const compress = await hostHasZstd(address, hostName);

  const stageOne = async ({name, content, executable}) => {
    // `name` may be pathBasename(customLocalPath) for single-file custom
    // playbooks and can contain spaces/quotes/metacharacters — quote it.
    const head = compress ? await compressBuffer(content) : content;
    return sshRun(address, receiveCommand(shellQuote(name), compress, executable), {head});
  };
  const results = await Promise.all(needed.map(stageOne));
  for (let i = 0; i < results.length; i++) {
    if (results[i].code !== 0) {
      throw new Error(
        `failed to stage ${needed[i].name} on ${hostName}: ${failureText(results[i])}`
      );
    }
  }
}

// The file descriptors for LIB_FILES' upload, shared across every staged
// playbook on the host.
function libFileDescriptors() {
  return LIB_FILES.map(({name, path, executable}) => {
    const content = readFileSync(path);
    return {name, content, sha: fileSha(content), executable};
  });
}

// Ensure the staging dir on the remote has up-to-date copies of the wrapper,
// helper library, and a single-file playbook script. `customLocalPath`
// overrides the default playbook location for custom scripts (paths
// containing /). Returns the remote filename used in the staging dir so the
// caller can construct the full remote path.
export async function stagePlaybookFiles(address, hostName, playbookName, customLocalPath) {
  if (customLocalPath && !existsSync(customLocalPath)) {
    throw new Error(`playbook not found locally: ${customLocalPath}`);
  }
  const playbookLocalPath = customLocalPath || requirePlaybook(playbookName);
  const playbookContent = readFileSync(playbookLocalPath);
  const remoteName = customLocalPath ? pathBasename(customLocalPath) : `playbash-${playbookName}`;

  const files = [
    ...libFileDescriptors(),
    {name: remoteName, content: playbookContent, sha: fileSha(playbookContent), executable: true}
  ];
  await uploadStagedFiles(address, hostName, files);
  return remoteName;
}

// Stage a directory tree as a playbook bundle. The directory must contain
// an executable main.sh entry point — the caller is responsible for
// validation (the runner's validateCustomPlaybookPath helper does this).
//
// The whole tree is tar'd and extracted into ~/.cache/playbash-staging/<dir>/
// (rm -rf'd first so stale files from a previous push don't linger). The
// wrapper + helper library are staged as siblings at the staging root, so
// the playbook can source $PLAYBASH_LIBS/playbash.sh unchanged. Helpers
// inside the directory are reachable via $(dirname "$0") from main.sh.
//
// Returns the remote entry path relative to STAGING_DIR (e.g. "mydir/main.sh")
// — same shape as stagePlaybookFiles, so the runner treats both uniformly.
export async function stagePlaybookDir(address, hostName, localDir) {
  const dirName = pathBasename(localDir.replace(/\/+$/, ''));
  if (!dirName || !SAFE_DIR_NAME_RE.test(dirName)) {
    throw new Error(`invalid playbook directory name "${dirName}" — must match [a-zA-Z0-9._-]+`);
  }
  if (RESERVED_DIR_NAMES.has(dirName)) {
    throw new Error(`playbook directory name "${dirName}" conflicts with a staged library file`);
  }

  await stageLibs(address, hostName);

  // Tar the directory contents (the . at the end captures dotfiles too) and
  // upload + extract in one ssh call. Wipe any previous stage of the same
  // dir so stale files from a previous push don't linger. Pipe through zstd
  // when both ends support it — typical playbook trees are shell scripts, so
  // compression cuts bytes 3-5× at a CPU cost smaller than LAN transfer time.
  const compress = await hostHasZstd(address, hostName);

  const remoteDir = `${STAGING_DIR}/${dirName}`;
  const extractCmd = compress ? `zstd -d | tar xf - -C ${remoteDir}` : `tar xf - -C ${remoteDir}`;
  const cmd =
    `mkdir -p ${STAGING_DIR} && rm -rf ${remoteDir} && ` + `mkdir -p ${remoteDir} && ${extractCmd}`;
  const r = await sshRun(address, cmd, {
    input: [tarFolder(localDir), ...(compress ? [createZstdCompress()] : [])]
  });
  if (r.code !== 0) {
    throw new Error(`failed to stage directory ${localDir} on ${hostName}: ${failureText(r)}`);
  }

  return `${dirName}/main.sh`;
}

// --- tar and zstd on this machine ---

// Both run detached, out of reach of a single Ctrl-C, as in runChild.
function spawnTar(args, stdio) {
  const tar = spawn('tar', args, {stdio, detached: true});
  registerChild(tar);
  return tar;
}

// A folder as a tar stream, the first stage of a pipeline. Dotfiles included.
export async function* tarFolder(localDir) {
  const tar = spawnTar(['cf', '-', '-C', localDir, '.'], ['ignore', 'pipe', 'pipe']);
  const ended = ending(tar);
  try {
    yield* tar.stdout;
    const end = await ended;
    if (end.code !== 0) throw new Error(failureText(end));
  } finally {
    tar.kill();
  }
}

// The last stage of a pipeline: unpacks a tar stream into a folder here. tar
// stops at the archive's end mark, which the stream can outlast, and what is
// left is read and dropped, so the stages before this one end normally.
export const untarInto = localDir => async source => {
  const tar = spawnTar(['xf', '-', '-C', localDir], ['pipe', 'ignore', 'pipe']);
  const ended = ending(tar);
  let reading = true;
  const gone = new Promise(resolve => tar.stdin.once('close', resolve));
  gone.then(() => (reading = false));
  tar.stdin.on('error', () => (reading = false));
  for await (const chunk of source) {
    if (!reading) {
      if ((await ended).code !== 0) break;
    } else if (!tar.stdin.write(chunk)) {
      await Promise.race([gone, new Promise(resolve => tar.stdin.once('drain', resolve))]);
    }
  }
  tar.stdin.end();
  const end = await ended;
  if (end.code !== 0) throw new Error(failureText(end));
};

const compressBuffer = promisify(zstdCompress);

// --- public API ---

// Ensure the wrapper and the helper library at the staging root match the
// package's copies (probe + conditional upload). Throws on failure.
export function stageLibs(address, hostName) {
  return uploadStagedFiles(address, hostName, libFileDescriptors());
}

// Copy the wrapper and the helper library into this machine's staging folder
// for an @self run, as a run stages them on a remote host, so a hand run
// finds the helper at its default path here too. Through a temporary file
// and a rename, as receiveCommand. Returns the folder.
export function stageLocalLibs() {
  mkdirSync(STAGING_DIR_LOCAL, {recursive: true});
  for (const {name, content, executable} of libFileDescriptors()) {
    const dest = join(STAGING_DIR_LOCAL, name);
    let current = null;
    try {
      current = readFileSync(dest);
    } catch {}
    if (current?.equals(content)) continue;
    const tmp = join(STAGING_DIR_LOCAL, `.${name}.${process.pid}`);
    writeFileSync(tmp, content, {mode: executable ? 0o755 : 0o644});
    renameSync(tmp, dest);
  }
  return STAGING_DIR_LOCAL;
}

// Ensure the Python PTY wrapper is staged at STAGING_DIR on the remote, for
// `exec`, which needs no helper. Cached by wrapper SHA-256 so repeat runs
// cost zero ssh calls; `force` uploads past the cache, for a host whose
// copy is gone. Returns the remote wrapper path.
export async function ensureWrapper(address, hostName, {force = false} = {}) {
  const sha = wrapperSha();
  const cached = loadCache(hostName);
  if (!force && cached && cached.wrapperSha === sha && cached.remotePath === WRAPPER_STAGED) {
    return WRAPPER_STAGED;
  }
  await stageWrapper(address, hostName);
  saveCache(hostName, {wrapperSha: sha, remotePath: WRAPPER_STAGED});
  return WRAPPER_STAGED;
}
