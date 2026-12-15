// src/transfer.js — `playbash put` and `playbash get`, for files and folders.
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

import {COLOR, buildStatusLine, finish, show, truncateStatus} from './output.js';
import {die} from './errors.js';
import {forHost, runTransfers} from './runner.js';
import {shellQuote, shellQuotePath} from './shell-escape.js';
import {failureText, localRun, sshRun, tarFolder, untarInto} from './staging.js';
import {hostHasZstd} from './capabilities.js';

// The shell expands `~` in an argument before playbash sees it, to this
// machine's home, which another host need not have (a Mac's is in /Users). So
// that prefix of a remote path goes back to `~`, for the host to expand.
function normalizeRemotePath(path) {
  const home = homedir();
  if (path === home) return '~';
  if (path.startsWith(home + '/')) return '~' + path.slice(home.length);
  return path;
}

// The shell a transfer runs its commands in; compression pays only on a wire.
async function shellFor({name, address, isSelf}) {
  if (isSelf) return {run: localRun, compress: false};
  return {
    run: (cmd, options) => sshRun(address, cmd, options),
    compress: await hostHasZstd(address, name)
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

// Run `transfer` for every target, one with no status board.
async function transferAll(label, validated, transfer) {
  const {targets, offline} = validated;
  if (targets.length > 1 || offline.has(targets[0].name)) {
    await runTransfers(label, validated, transfer);
    return;
  }
  const [target] = targets;
  const start = Date.now();
  const showStatus = (ok, status) =>
    show(
      buildStatusLine({
        ok,
        hostName: target.name,
        playbook: label,
        status,
        elapsed: ((Date.now() - start) / 1000).toFixed(1)
      }) + '\n'
    );
  try {
    const message = await transfer(target);
    showStatus(true, '');
    show(`  ${COLOR.dim}${message}${COLOR.reset}\n`);
  } catch ({message}) {
    const status = truncateStatus(message);
    showStatus(false, status);
    if (status !== message) {
      for (const line of message.split(/\r?\n/)) show(`  ${line}\n`);
    }
    await finish(1);
  }
}

// Both take the targets that bin/playbash resolved and checked.

export async function cmdPut(validated, localTemplate, remoteArg, sudoPassword) {
  const remoteTemplate = normalizeRemotePath(remoteArg || localTemplate);
  const perHost = localTemplate.includes('{host}');
  if (!perHost && !existsSync(localTemplate)) die(`local path not found: ${localTemplate}`);
  const local = perHost ? null : statSync(localTemplate);
  const piped = local && !local.isFile() && !local.isDirectory() && readFileSync(localTemplate);

  await transferAll('put', validated, async target => {
    const from = forHost(localTemplate, target.name);
    if (!existsSync(from)) {
      if (perHost) return 'skipped (file not found)';
      throw new Error(`not found: ${from}`);
    }
    const intoFolder = remoteTemplate.endsWith('/') && !statSync(from).isDirectory();
    const to = forHost(remoteTemplate, target.name) + (intoFolder ? basename(from) : '');
    await putOne(await shellFor(target), from, to, piped, sudoPassword);
    return `${from} → ${to}`;
  });
}

export async function cmdGet(validated, remoteArg, localArg, sudoPassword) {
  const remoteTemplate = normalizeRemotePath(remoteArg);
  const several = validated.targets.length > 1;
  const base = basename(remoteTemplate);
  const localTemplate = localArg || (several ? `{host}-${base}` : base);
  if (several && !localTemplate.includes('{host}')) {
    die(`multiple targets require {host} in the local path to avoid overwrites`);
  }

  await transferAll('get', validated, async target => {
    const from = forHost(remoteTemplate, target.name);
    const to = forHost(localTemplate, target.name);
    await getOne(await shellFor(target), from, to, sudoPassword);
    return `${from} → ${to}`;
  });
}
