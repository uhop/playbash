// src/errors.js — the way out on a user's error.

export function die(msg, code = 2) {
  process.stderr.write(`playbash: ${msg}\n`);
  process.exit(code);
}
