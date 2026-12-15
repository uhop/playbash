// src/logs.js — the run logs, HOST/COMMAND/TIMESTAMP.log under LOG_DIR.

import {readdirSync, statSync} from 'node:fs';
import {join, relative, sep} from 'node:path';

import {LOG_DIR} from './paths.js';

// The logs of every host, of one, or of one command there, as {host, command,
// name, path}. A name is a timestamp, so names sort by age.
export function listLogs(host = '', command = '') {
  let entries;
  try {
    entries = readdirSync(join(LOG_DIR, host, command), {recursive: true, withFileTypes: true});
  } catch {
    return [];
  }
  const logs = [];
  for (const {name, parentPath} of entries) {
    const [host, command] = relative(LOG_DIR, parentPath).split(sep);
    if (command && name.endsWith('.log')) {
      logs.push({host, command, name, path: join(parentPath, name)});
    }
  }
  return logs;
}

// The same with each log's size and mtime.
export function measureLogs(host, command) {
  const logs = [];
  for (const log of listLogs(host, command)) {
    const st = statSync(log.path, {throwIfNoEntry: false});
    if (st) logs.push({...log, size: st.size, mtime: st.mtimeMs});
  }
  return logs;
}

export function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}
