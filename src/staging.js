// src/staging.js — what a run puts in ~/.cache/playbash-staging on a host, and
// the local and remote shells that do it.
//
// Every run stages the package's wrapper and helpers there (LIB_FILES). One ssh
// call compares SHA-256 hashes, so the host's own files decide what to upload.
// `exec` needs the wrapper alone and trusts a local record of it, with no such
// call; its command line checks that the file is there.
//
// A pushed playbook lands beside them: a file, or a folder with its main.sh.

import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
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
import {hostCache} from './host-cache.js';

export const WRAPPER_STAGED = `${STAGING_DIR}/playbash-wrap.py`;

// A folder's name goes into `rm -rf` on the host, unquoted.
const SAFE_DIR_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const LIB_FILES = [
  {name: 'playbash-wrap.py', path: PTY_WRAPPER, executable: true},
  {name: 'playbash.sh', path: HELPER_LIB, executable: false},
  {name: 'playbash-pkg.sh', path: PKG_LIB, executable: false}
];
const RESERVED_DIR_NAMES = new Set(LIB_FILES.map(f => f.name));

// --- ssh helpers ---

// Run a command on a host. Resolves {code, stdout, stderr}. Options:
//   head   — Buffer or string for stdin, before `input`
//   input  — stream stages that end in the command's stdin
//   output — stream stages its stdout goes to; `stdout` is then empty
// Rejects when a stage fails here: a local file, a local tar, a full disk.
//
// Detached: a single Ctrl-C interrupts one host, and the terminal sends it
// to the runner's whole process group, so an ssh left in that group
// (another host's staging or sidecar fetch) would die with it.
export function sshRun(address, remoteCmd, options) {
  return runChild('ssh', ['-o', 'BatchMode=yes', address, '--', remoteCmd], options);
}

// sshRun's counterpart for this machine: the same command through a local sh.
export function localRun(cmd, options) {
  return runChild('sh', ['-c', cmd], options);
}

async function runChild(command, args, {head, input, output} = {}) {
  const proc = spawn(command, args, {
    stdio: [head != null || input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    detached: true
  });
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

const fileSha = content => createHash('sha256').update(content).digest('hex');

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

// Upload one file, {name, content, executable}, to the staging folder.
async function upload(address, hostName, compress, {name, content, executable}) {
  const head = compress ? await compressBuffer(content) : content;
  const r = await sshRun(address, receiveCommand(shellQuote(name), compress, executable), {head});
  if (r.code !== 0) throw new Error(`failed to stage ${name} on ${hostName}: ${failureText(r)}`);
}

// The staged copies of `fileNames`, as a Map of name → {sha, executable}. In
// Python, which every host has for the wrapper.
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

// Upload those of `files`, {name, content, sha, executable}, that the host
// lacks or has in another version.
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
  const compress = await hostHasZstd(address, hostName);
  await Promise.all(needed.map(f => upload(address, hostName, compress, f)));
}

const libFileDescriptors = () =>
  LIB_FILES.map(({name, path, executable}) => {
    const content = readFileSync(path);
    return {name, content, sha: fileSha(content), executable};
  });

// Stage a playbook file beside the wrapper and the helpers: this machine's copy
// of `playbookName`, or the file at `customLocalPath`. Returns its name there.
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

// Stage a folder as a playbook, its whole tree each time. Returns its entry
// point's path in the staging folder. The caller checked that it has a main.sh.
export async function stagePlaybookDir(address, hostName, localDir) {
  const dirName = pathBasename(localDir.replace(/\/+$/, ''));
  if (!dirName || !SAFE_DIR_NAME_RE.test(dirName)) {
    throw new Error(`invalid playbook directory name "${dirName}" — must match [a-zA-Z0-9._-]+`);
  }
  if (RESERVED_DIR_NAMES.has(dirName)) {
    throw new Error(`playbook directory name "${dirName}" conflicts with a staged library file`);
  }

  await stageLibs(address, hostName);

  const compress = await hostHasZstd(address, hostName);
  const remoteDir = `${STAGING_DIR}/${dirName}`;
  const extractCmd = compress ? `zstd -d | tar xf - -C ${remoteDir}` : `tar xf - -C ${remoteDir}`;
  const cmd = `rm -rf ${remoteDir} && mkdir -p ${remoteDir} && ${extractCmd}`;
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

// --- the wrapper and the helpers ---

export function stageLibs(address, hostName) {
  return uploadStagedFiles(address, hostName, libFileDescriptors());
}

// The same in this machine's staging folder, for @self. Returns the folder.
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

const stagedWrappers = hostCache('staging');

// Stage the wrapper alone, for `exec`, unless the record says the host has it.
// `force` is for a host that has lost it.
export async function ensureWrapper(address, hostName, {force = false} = {}) {
  const content = readFileSync(PTY_WRAPPER);
  const wrapperSha = fileSha(content);
  if (!force && stagedWrappers.load(hostName)?.wrapperSha === wrapperSha) return;
  const compress = await hostHasZstd(address, hostName);
  await upload(address, hostName, compress, {name: 'playbash-wrap.py', content, executable: true});
  stagedWrappers.save(hostName, {wrapperSha});
}
