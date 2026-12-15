// src/commands.js — the subcommands that run nothing on a host: `list`,
// `hosts`, `log`, and what bash completion asks for.

import {readFileSync, readdirSync, unlinkSync, rmdirSync, writeSync} from 'node:fs';
import {join} from 'node:path';

import {COLOR, show, showLog, stripAnsi} from './output.js';
import {die} from './errors.js';
import {isSelfAddress, loadInventory} from './inventory.js';
import {humanSize, listLogs, measureLogs} from './logs.js';
import {COMPLETION_SCRIPT, LOG_DIR, PLAYBOOK_DIR, PLAYBOOK_PREFIX} from './paths.js';
import {listPlaybooks} from './playbooks.js';

// --- log ---

function latestLog(host, command) {
  const logs = listLogs(host, command);
  if (logs.length > 0) return logs.reduce((a, b) => (b.name > a.name ? b : a)).path;
  if (command) die(`no logs for ${host}/${command}`);
  die(host ? `no logs for host ${host}` : `no logs in ${LOG_DIR}`);
}

// `hostArg` can be a log's path too.
export async function cmdLog(hostArg, commandArg) {
  const isPath = hostArg && (hostArg.includes('/') || hostArg.endsWith('.log'));
  const target = isPath ? hostArg : latestLog(hostArg, commandArg);
  try {
    await showLog(target);
  } catch (err) {
    die(`cannot read ${target}: ${err.message}`);
  }
  show(`\nplaybash: log ${target}\n`);
}

// --- log --stats ---

// Rows of a key, its number of logs, and their size, by key.
function sizeRows(logs, keyOf) {
  const sizes = new Map();
  for (const log of logs) {
    const key = keyOf(log);
    const sum = sizes.get(key) ?? {files: 0, bytes: 0};
    ++sum.files;
    sum.bytes += log.size;
    sizes.set(key, sum);
  }
  return [...sizes]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, {files, bytes}]) => [key, `${files}`, humanSize(bytes)]);
}

const totalSize = logs => logs.reduce((sum, {size}) => sum + size, 0);
const countFiles = n => `${n} file${n === 1 ? '' : 's'}`;

function printTable(rows, indent = '') {
  if (rows.length === 0) return;
  const widths = rows[0].map((_, col) => Math.max(...rows.map(r => stripAnsi(r[col]).length)));
  for (const row of rows) {
    const line = row
      .map((cell, i) => {
        const pad = widths[i] - stripAnsi(cell).length;
        return i === 0 ? cell + ' '.repeat(pad) : ' '.repeat(pad) + cell;
      })
      .join('  ');
    process.stdout.write(`${indent}${line}\n`);
  }
}

export function cmdLogStats(hostArg, commandArg, byCommand) {
  const logs = measureLogs(hostArg, commandArg);
  if (logs.length === 0) {
    const scope = commandArg ? `${hostArg}/${commandArg}` : hostArg || LOG_DIR;
    process.stdout.write(`no logs in ${scope}\n`);
    return;
  }

  if (byCommand) {
    for (const [host, files, size] of sizeRows(logs, log => log.host)) {
      process.stdout.write(
        `  ${COLOR.bold}${host}${COLOR.reset}  ${countFiles(Number(files))}, ${size}\n`
      );
      const ofHost = logs.filter(log => log.host === host);
      printTable(
        sizeRows(ofHost, log => log.command),
        '    '
      );
      process.stdout.write('\n');
    }
  } else {
    const key = hostArg ? 'command' : 'host';
    const header = [key, 'files', 'size'].map(title => `${COLOR.dim}${title}${COLOR.reset}`);
    printTable([header, ...sizeRows(logs, log => log[key])], '  ');
  }

  process.stdout.write(
    `\n${COLOR.bold}${logs.length}${COLOR.reset} log file${logs.length === 1 ? '' : 's'}, ` +
      `${COLOR.bold}${humanSize(totalSize(logs))}${COLOR.reset} in ${LOG_DIR}\n`
  );
}

// --- log --prune ---

function parseAge(str) {
  const m = /^(\d+)([wdhm])$/.exec(str);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  const unit = m[2];
  const ms =
    unit === 'w'
      ? n * 604800000
      : unit === 'd'
        ? n * 86400000
        : unit === 'h'
          ? n * 3600000
          : n * 60000;
  return ms;
}

// Remove `dir` and the folders under it that hold nothing.
function pruneEmptyDirs(dir) {
  let entries;
  try {
    entries = readdirSync(dir, {withFileTypes: true});
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) pruneEmptyDirs(join(dir, e.name));
  }
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  if (entries.length === 0) {
    try {
      rmdirSync(dir);
    } catch {}
  }
}

export function cmdLogPrune(hostArg, commandArg, ageStr, apply, verbose) {
  const ms = parseAge(ageStr);
  if (ms == null) die(`invalid age "${ageStr}" — use e.g. 2w, 7d, 24h, 30m`);

  const cutoff = Date.now() - ms;
  const old = measureLogs(hostArg, commandArg).filter(log => log.mtime < cutoff);
  if (old.length === 0) {
    const scope = commandArg ? `${hostArg}/${commandArg}` : hostArg || 'any host';
    process.stdout.write(`no logs older than ${ageStr} for ${scope}\n`);
    return;
  }

  if (!apply) {
    if (verbose) {
      for (const {host, command, name} of old) {
        process.stdout.write(`  ${COLOR.dim}${join(host, command, name)}${COLOR.reset}\n`);
      }
      process.stdout.write('\n');
    }
    process.stdout.write(
      `${COLOR.bold}dry run${COLOR.reset} — would delete ${countFiles(old.length)}, ${humanSize(totalSize(old))}\n`
    );
    process.stdout.write(`re-run with --apply to delete\n`);
    return;
  }

  const deleted = old.filter(({path}) => {
    try {
      unlinkSync(path);
      return true;
    } catch {
      return false;
    }
  });
  pruneEmptyDirs(LOG_DIR);
  process.stdout.write(
    `deleted ${countFiles(deleted.length)}, freed ${humanSize(totalSize(deleted))}`
  );
  const errors = old.length - deleted.length;
  if (errors > 0) process.stdout.write(` (${errors} error${errors === 1 ? '' : 's'})`);
  process.stdout.write('\n');
}

// --- list ---

function playbooksOrDie() {
  try {
    return listPlaybooks();
  } catch (err) {
    die(`cannot list playbooks: ${err.message}`);
  }
}

export function cmdList() {
  const playbooks = playbooksOrDie();
  if (playbooks.length === 0) {
    process.stderr.write(
      `no playbooks found in ${PLAYBOOK_DIR} (looking for ${PLAYBOOK_PREFIX}*) — run 'playbash doctor' to diagnose\n`
    );
    return;
  }
  for (const {name, bundled} of playbooks) {
    process.stdout.write(bundled ? `${name}  (bundled)\n` : `${name}\n`);
  }
}

// What completion offers for a playbook, one name per line.
export function cmdCompletePlaybooks() {
  for (const {name} of playbooksOrDie()) process.stdout.write(`${name}\n`);
}

// --- hosts ---

// Two sections: the hosts with their addresses, and the groups, each
// followed by its hosts when the definition names a group or a removal.
export async function cmdHosts() {
  const inv = loadInventory();
  if (!inv.present) {
    process.stderr.write(`no inventory at ${inv.path}\n`);
    return;
  }
  if (inv.hosts.size === 0 && inv.groups.size === 0) {
    process.stderr.write(`inventory at ${inv.path} is empty\n`);
    return;
  }

  const hostNames = [...inv.hosts.keys()].sort();
  if (hostNames.length > 0) {
    const selfFlags = await Promise.all(
      hostNames.map(name => isSelfAddress(inv.hosts.get(name).address))
    );
    const self = new Set(hostNames.filter((_, i) => selfFlags[i]));
    const width = Math.max(...hostNames.map(n => n.length));
    const addrWidth = Math.max(...hostNames.map(n => inv.hosts.get(n).address.length));
    const line = name => {
      const addr = inv.hosts.get(name).address;
      const tag = self.has(name) ? '  (self)' : '';
      return `${name.padEnd(width)}  ${addr.padEnd(addrWidth)}${tag}`;
    };
    for (const name of hostNames) process.stdout.write(`${line(name)}\n`);
  }
  if (inv.groups.size > 0) {
    const groupNames = [...inv.groups.keys()].sort();
    const prefix = hostNames.length > 0 ? '\n' : '';
    process.stdout.write(`${prefix}groups:\n`);
    const width = Math.max(...groupNames.map(n => n.length));
    for (const name of groupNames) {
      const members = inv.groups.get(name).join(', ');
      const hosts = inv.expanded.get(name).join(', ');
      const shown = members === hosts ? members : `${members}  → ${hosts}`;
      process.stdout.write(`  ${name.padEnd(width)}  ${shown}\n`);
    }
  }
}

// --- bash completion ---

// What completion offers for a target, one name per line. It doesn't say which
// host is this machine, since that takes DNS lookups at every Tab.
export function cmdCompleteTargets() {
  const inv = loadInventory();
  const names = new Set(['@self', ...inv.groups.keys(), ...inv.hosts.keys()]);
  for (const n of [...names].sort()) process.stdout.write(`${n}\n`);
}

// For `eval "$(playbash --bash-completion)"`. Written at once, since the caller
// exits right after, and process.stdout would still hold a part of it for a pipe.
export function cmdBashCompletion() {
  const script = readFileSync(COMPLETION_SCRIPT, 'utf8');
  writeSync(1, script);
}
