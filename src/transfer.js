// src/transfer.js — `playbash put` / `playbash get` file transfer.
//
// User-facing single-file and tar-based directory transfer with the same
// fan-out, status-board, and offline-detection UX as the playbook commands.
// Both subcommands take a pre-validated target list (computed by the
// dispatcher's resolveAndValidate) as their first argument, so this module
// has no dependency on parseArgs / CLI globals.
//
// Content streams both ways, so a file's size never matters to memory.

import {randomBytes} from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join, posix} from 'node:path';
import {Readable} from 'node:stream';
import {createZstdCompress, createZstdDecompress} from 'node:zlib';

import {COLOR, buildStatusLine, truncateStatus} from './render.js';
import {die} from './errors.js';
import {isSelfAddress} from './inventory.js';
import {expandTemplate, runFanout} from './runner.js';
import {shellQuote, shellQuotePath} from './shell-escape.js';
import {failureText, localRun, sshRun, tarFolder, untarInto} from './staging.js';
import {hostHasZstd} from './capabilities.js';

// Bash expands `~` and `~user` on the command line BEFORE playbash sees the
// argument, so `playbash put all foo ~/.config/bar` arrives as
// `... /home/eugene/.config/bar`. That literal absolute path then fails on
// any host where the operator's local home prefix doesn't exist (macOS uses
// /Users/<name>; a Mac in the fleet was the trigger). Detect the operator's
// local home prefix and rewrite to a literal `~`, so the remote shell
// expands it per-target. The remote path resolution belongs on the remote.
//
// Only intended for the user-supplied remote path argument of put/get.
// Local paths and the runner's own remote paths (which already use a
// literal `~/...`) are unaffected.
function normalizeRemotePath(path) {
  const home = homedir();
  if (path === home) return '~';
  if (path.startsWith(home + '/')) return '~' + path.slice(home.length);
  return path;
}

// The shell a transfer runs its commands in. `@self` is `localhost`, which
// known_hosts need not list, so this machine gets a local sh, as `exec` and
// `run` already do; compression only pays across the wire.
async function shellFor(address, hostName) {
  if (await isSelfAddress(address)) return {run: localRun, compress: false};
  return {
    run: (cmd, options) => sshRun(address, cmd, options),
    compress: await hostHasZstd(address, hostName)
  };
}

// Run a transfer's command and return its stdout, or throw the host's own
// words. `sudo -S` takes the password as the first line of stdin, and the rest
// flows to the command. -k: a cached credential would skip that read and leave
// the password in the data (a local sudo shares the operator's ticket).
async function runOn({run}, cmd, sudoPassword, options) {
  const r = sudoPassword
    ? await run(`sudo -k -S sh -c ${shellQuote(cmd)}`, {...options, head: `${sudoPassword}\n`})
    : await run(cmd, options);
  if (r.code === 0) return r.stdout;
  if (sudoPassword && /sorry, try again|authentication failed/i.test(r.stderr)) {
    throw new Error('wrong password');
  }
  throw new Error(failureText(r));
}

// `piped` is the content of a path that is neither a file nor a folder, read
// once for every host. Both paths are the operator's and may hold spaces,
// quotes, or a leading `~`, which shellQuotePath leaves to the remote shell.
async function putOne(shell, localPath, remotePath, piped, sudoPassword) {
  const {compress} = shell;
  const pack = compress ? [createZstdCompress()] : [];
  const q = shellQuotePath(remotePath);
  const st = statSync(localPath);
  if (st.isDirectory()) {
    const unpack = `${compress ? 'zstd -d | ' : ''}tar xf - -C ${q}`;
    await runOn(shell, `mkdir -p ${q} && ${unpack}`, sudoPassword, {
      input: [tarFolder(localPath), ...pack]
    });
    return;
  }

  const size = piped ? piped.length : st.size;
  let content;
  if (piped) content = Readable.from(piped);
  else content = size > 0 ? createReadStream(localPath, {end: size - 1}) : Readable.from([]);
  // The file arrives under a temporary name, mode 0600, and takes its own name
  // only whole and with its own mode, so nothing reads half a file, or a
  // secret before its mode is set.
  const folder = shellQuotePath(posix.dirname(remotePath));
  const mode = (st.mode & 0o7777).toString(8).padStart(4, '0');
  const isFolder = shellQuote(
    `${remotePath} is a folder; end the path with / to put the file in it`
  );
  const command =
    `if [ -d ${q} ]; then echo ${isFolder} >&2; exit 1; fi; ` +
    `mkdir -p ${folder} && t=$(mktemp ${folder}/.playbash-put.XXXXXX) || exit 1; ` +
    `${compress ? 'zstd -d' : 'cat'} > "$t" && ` +
    `{ [ $(($(wc -c < "$t"))) -eq ${size} ] || { echo "the file arrived incomplete" >&2; false; }; } && ` +
    `chmod ${mode} "$t" && mv -f "$t" ${q} || { rm -f "$t"; exit 1; }`;
  await runOn(shell, command, sudoPassword, {input: [content, ...pack]});
}

// What a remote path is: `d`, or `f` and its mode, in GNU's stat or BSD's. For
// a path that isn't there, ls says why.
const kindCommand = q =>
  `if [ -d ${q} ]; then echo d; elif [ -e ${q} ]; then ` +
  `echo f $(stat -L -c %a ${q} 2>/dev/null || stat -L -f %Mp%Lp ${q}); ` +
  `else ls -Ld ${q} >/dev/null; exit 1; fi`;

// `COMMAND | zstd` with COMMAND's exit status, which sh has no option for: the
// status goes around the pipe on descriptor 4, the data on 3.
const zstdOf = command =>
  `{ s=$( { { ${command}; echo $? >&4; } | zstd -q >&3; } 4>&1 ) || exit 1; } 3>&1; exit $s`;

async function getOne(shell, remotePath, localPath, sudoPassword) {
  const {compress} = shell;
  const unpack = compress ? [createZstdDecompress()] : [];
  const q = shellQuotePath(remotePath);
  const [kind, mode] = (await runOn(shell, kindCommand(q), sudoPassword)).trim().split(' ');
  if (kind === 'd') {
    const tar = `tar cf - -C ${q} .`;
    mkdirSync(localPath, {recursive: true});
    await runOn(shell, compress ? zstdOf(tar) : tar, sudoPassword, {
      output: [...unpack, untarInto(localPath)]
    });
    return;
  }
  // no setuid or sticky bit on the host's word
  await writeLocal(localPath, parseInt(mode, 8) & 0o777, file =>
    runOn(shell, compress ? `zstd -q < ${q}` : `cat ${q}`, sudoPassword, {
      output: [...unpack, file]
    })
  );
}

const unfinished = new Set();
process.on('exit', () => {
  for (const path of unfinished) rmSync(path, {force: true});
});

// Write a local file as putOne writes a remote one: under a temporary name
// until it is whole. `fill` writes the stream it is given.
async function writeLocal(path, mode, fill) {
  const st = statSync(path, {throwIfNoEntry: false});
  if (st?.isDirectory()) throw new Error(`${path} is a folder; name the file to write in it`);
  if (st && !st.isFile()) {
    await fill(createWriteStream(path)); // a pipe or a device
    return;
  }
  const target = st ? realpathSync(path) : path;
  const folder = dirname(target);
  mkdirSync(folder, {recursive: true});
  const tmp = join(folder, `.playbash-get.${randomBytes(6).toString('hex')}`);
  unfinished.add(tmp);
  try {
    await fill(createWriteStream(tmp, {flags: 'wx', mode: 0o600}));
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, {force: true});
    unfinished.delete(tmp);
  }
}

// Single-host transfer wrapper (shared by put/get). Prints status line and
// exits the process on failure (the only fast path that doesn't go through
// the StatusBoard, since one target doesn't need a board).
async function runTransferSingle(target, mode, transferFn) {
  const start = Date.now();
  const seconds = () => ((Date.now() - start) / 1000).toFixed(1);
  try {
    const msg = await transferFn(target.name, target.address);
    process.stderr.write(
      buildStatusLine({
        ok: true,
        hostName: target.name,
        playbook: mode,
        label: null,
        status: '',
        elapsed: seconds()
      }) + '\n'
    );
    if (msg) process.stderr.write(`  ${COLOR.dim}${msg}${COLOR.reset}\n`);
  } catch (err) {
    const status = truncateStatus(err.message);
    process.stderr.write(
      buildStatusLine({
        ok: false,
        hostName: target.name,
        playbook: mode,
        label: null,
        status,
        elapsed: seconds()
      }) + '\n'
    );
    if (status !== err.message) {
      for (const line of err.message.split(/\r?\n/)) process.stderr.write(`  ${line}\n`);
    }
    process.exit(1);
  }
}

// Upload a file or directory to one or more targets.
//
// `validated` is the {targets, offlineNames, parallelLimit, ...} bundle
// produced by the dispatcher's resolveAndValidate — having the dispatcher
// pre-validate keeps this module free of CLI-global dependencies.
export async function cmdPut(validated, localPathTemplate, remotePathArg, sudoPassword) {
  // Normalize the operator-side home prefix so the remote shell does the
  // home resolution per-target (see normalizeRemotePath). Local path is
  // operator-side and is left untouched.
  const remoteTemplate = normalizeRemotePath(remotePathArg || localPathTemplate);
  const hasLocalTemplate = localPathTemplate.includes('{host}');
  if (!hasLocalTemplate && !existsSync(localPathTemplate))
    die(`local path not found: ${localPathTemplate}`);
  const {targets, offlineNames, offlineReasons, parallelLimit} = validated;
  const local = hasLocalTemplate ? null : statSync(localPathTemplate);
  const piped = local && !local.isFile() && !local.isDirectory() && readFileSync(localPathTemplate);

  const doPut = async (hostName, address) => {
    const lp = expandTemplate(localPathTemplate, {host: hostName});
    if (!existsSync(lp)) {
      if (hasLocalTemplate) return 'skipped (file not found)';
      throw new Error(`not found: ${lp}`);
    }
    const isDir = statSync(lp).isDirectory();
    const rp = expandTemplate(
      remoteTemplate.endsWith('/') && !isDir ? remoteTemplate + basename(lp) : remoteTemplate,
      {host: hostName}
    );
    await putOne(await shellFor(address, hostName), lp, rp, piped, sudoPassword);
    return `${lp} → ${rp}`;
  };

  if (targets.length === 1 && !offlineNames.has(targets[0].name)) {
    await runTransferSingle(targets[0], 'put', doPut);
  } else {
    await runFanout({
      targets,
      parallelLimit,
      offlineNames,
      offlineReasons,
      transfer: {label: 'put', fn: doPut}
    });
  }
}

// Download a file or directory from one or more targets.
export async function cmdGet(validated, remoteTemplateArg, localPathArg, sudoPassword) {
  // Normalize the operator-side home prefix so the remote shell does the
  // home resolution per-target (see normalizeRemotePath).
  const remoteTemplate = normalizeRemotePath(remoteTemplateArg);
  const {targets, offlineNames, offlineReasons, parallelLimit} = validated;
  const remoteBase = basename(remoteTemplate);
  const defaultLocal = targets.length === 1 ? remoteBase : `{host}-${remoteBase}`;
  const localTemplate = localPathArg || defaultLocal;
  if (targets.length > 1 && !localTemplate.includes('{host}')) {
    die(`multiple targets require {host} in the local path to avoid overwrites`);
  }

  const doGet = async (hostName, address) => {
    const rp = expandTemplate(remoteTemplate, {host: hostName});
    const lp = expandTemplate(localTemplate, {host: hostName});
    await getOne(await shellFor(address, hostName), rp, lp, sudoPassword);
    return `${rp} → ${lp}`;
  };

  if (targets.length === 1 && !offlineNames.has(targets[0].name)) {
    await runTransferSingle(targets[0], 'get', doGet);
  } else {
    await runFanout({
      targets,
      parallelLimit,
      offlineNames,
      offlineReasons,
      transfer: {label: 'get', fn: doGet}
    });
  }
}
