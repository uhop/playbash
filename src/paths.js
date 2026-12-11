// src/paths.js — shared filesystem path constants.

import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// The user's playbooks on this machine, and a host's installed ones.
export const PLAYBOOK_DIR = join(homedir(), '.local', 'bin');
export const PLAYBOOK_PREFIX = 'playbash-';

// Files the package ships: the remote side it stages, the completion script,
// and the example playbooks a name falls back to.
// REMOTE_DIR is what `playbash --libs` prints, for scripts outside a run.
export const REMOTE_DIR = fileURLToPath(new URL('../remote', import.meta.url));
export const HELPER_LIB = join(REMOTE_DIR, 'playbash.sh');
export const PKG_LIB = join(REMOTE_DIR, 'playbash-pkg.sh');
export const PTY_WRAPPER = join(REMOTE_DIR, 'playbash-wrap.py');
export const COMPLETION_SCRIPT = fileURLToPath(new URL('./completion.bash', import.meta.url));
export const EXAMPLES_DIR = fileURLToPath(new URL('../examples/', import.meta.url));

// Host-local playbook additions (`playbash_local` in playbash.sh): on each
// machine only, like the inventory. The second form is the literal `~` path
// for a remote shell.
export const LOCAL_DIR = join(homedir(), '.config', 'playbash', 'local');
export const LOCAL_DIR_REMOTE = '~/.config/playbash/local';

// Per-run logs (one file per host/command/timestamp).
export const LOG_DIR = join(homedir(), '.cache', 'playbash', 'runs');

// Staging directory used on the *remote* side for every run, as a literal
// `~` path the remote shell expands, and the same folder on this machine.
export const STAGING_DIR = '~/.cache/playbash-staging';
export const STAGING_DIR_LOCAL = join(homedir(), '.cache', 'playbash-staging');
