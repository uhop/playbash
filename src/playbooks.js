// src/playbooks.js — this machine's playbooks by name: the user's own in
// ~/.local/bin/playbash-<name>, then the examples the package bundles.

import {readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';

import {EXAMPLES_DIR, PLAYBOOK_DIR, PLAYBOOK_PREFIX} from './paths.js';

const isFile = path => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const entries = dir => {
  try {
    return readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
};

// The file a name runs here: the user's copy, else the bundled example, else
// null. A file only, since a name such as `..` passes the name check.
export function findPlaybook(name) {
  const own = join(PLAYBOOK_DIR, `${PLAYBOOK_PREFIX}${name}`);
  if (isFile(own)) return own;
  const bundled = join(EXAMPLES_DIR, name);
  return isFile(bundled) ? bundled : null;
}

export function requirePlaybook(name) {
  const path = findPlaybook(name);
  if (!path) {
    throw new Error(
      `playbook "${name}" not found: no ${join(PLAYBOOK_DIR, `${PLAYBOOK_PREFIX}${name}`)} and no bundled example`
    );
  }
  return path;
}

// Every name this machine can run, sorted, as {name, bundled}; the user's own
// copy hides a bundled example of the same name.
export function listPlaybooks() {
  // Defensive: ignore any `.js` file that happens to share the prefix.
  const own = entries(PLAYBOOK_DIR)
    .filter(f => f.startsWith(PLAYBOOK_PREFIX) && !f.endsWith('.js'))
    .map(f => f.slice(PLAYBOOK_PREFIX.length));
  const mine = new Set(own);
  const bundled = entries(EXAMPLES_DIR).filter(name => !mine.has(name));
  return [...own, ...bundled].sort().map(name => ({name, bundled: !mine.has(name)}));
}
