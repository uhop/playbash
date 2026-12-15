// src/subprocess.js — run a tool for its exit code and output.

import {spawn} from 'node:child_process';

// Never rejects: {code, stdout, stderr, timedOut}, with code -1 for a tool that
// did not start or was killed past `timeoutMs`. `detached` keeps the
// terminal's Ctrl-C away from it.
export function run(cmd, args, {timeoutMs, detached = false} = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timer;
    const proc = spawn(cmd, args, {stdio: ['ignore', 'pipe', 'pipe'], detached});
    const end = (code, timedOut = false) => {
      clearTimeout(timer);
      resolve({code, stdout, stderr, timedOut});
    };
    proc.stdout.on('data', c => (stdout += c));
    proc.stderr.on('data', c => (stderr += c));
    proc.on('error', err => {
      stderr ||= err.message;
      end(-1);
    });
    proc.on('close', code => end(code ?? -1));
    if (timeoutMs) {
      timer = setTimeout(() => {
        proc.kill('SIGKILL');
        end(-1, true);
      }, timeoutMs);
    }
  });
}
