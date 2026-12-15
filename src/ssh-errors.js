// src/ssh-errors.js — why ssh could not reach a host, by what it printed.

const FAILURES = [
  [
    /host key verification failed/i,
    'host key',
    'review ~/.ssh/known_hosts; consider `ssh-keygen -R <host>`'
  ],
  [
    /permission denied/i,
    'auth denied',
    'install your public key with `ssh-copy-id <host>`; `ssh-keygen -t ed25519` makes one'
  ],
  [/connection timed out/i, 'timeout', 'host offline or firewall blocking the connection'],
  [/connection refused/i, 'refused', 'sshd not running on the target, or wrong port'],
  [/no route to host/i, 'no route', 'network unreachable from this machine'],
  [
    /could not resolve hostname|name or service not known/i,
    'unknown host',
    'host not resolving — fix DNS / /etc/hosts, or set `HostName` in the matching ~/.ssh/config Host entry'
  ],
  [
    /kex_exchange_identification/i,
    'connection drop',
    'sshd dropped the connection — check remote logs'
  ]
];

// {reason, hint}, with no hint for a failure not in the list.
export function sshFailure(stderr) {
  const [, reason = 'offline', hint] = FAILURES.find(([text]) => text.test(stderr)) ?? [];
  return {reason, hint};
}
