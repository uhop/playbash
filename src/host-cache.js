// src/host-cache.js — what playbash remembers about a host, a JSON file each:
// ~/.cache/playbash/KIND/HOST.json.

import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

export function hostCache(kind) {
  const folder = join(homedir(), '.cache', 'playbash', kind);
  const pathOf = hostName => join(folder, `${hostName}.json`);
  return {
    load(hostName) {
      try {
        return JSON.parse(readFileSync(pathOf(hostName), 'utf8'));
      } catch {
        return null;
      }
    },
    save(hostName, entry) {
      mkdirSync(folder, {recursive: true});
      writeFileSync(pathOf(hostName), JSON.stringify(entry) + '\n');
    }
  };
}
