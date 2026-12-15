# Security policy

## Reporting a vulnerability

Don't report security vulnerabilities through public GitHub issues or pull requests.

Report privately through GitHub's
**[Private Vulnerability Reporting](https://github.com/uhop/playbash/security/advisories/new)** (the
**Report a vulnerability** button under the repository's **Security** tab). It opens a confidential
advisory that only the maintainers and you can see.

If GitHub reporting isn't available to you, email the maintainer at **eugene.lazutkin@gmail.com**
with `SECURITY` in the subject line. Don't disclose details publicly until a fix is released.

A report includes:

- the affected versions, the operating system of the machine that runs `playbash`, and of the
  target;
- the command and the options involved;
- the impact;
- steps to reproduce through a documented command, or a proof of concept;
- any suggested remediation.

## Scope

`playbash` runs on an operator's machine and connects over SSH to the hosts the operator lists in
the inventory. On each host it stages its helper files in `~/.cache/playbash-staging`, runs a
playbook or a command, and reads back the playbook's event report. On the operator's machine it
shows each host's output, writes logs under `~/.cache/playbash`, and copies files with `put` and
`get`. It serves no network requests.

The operator's own input is trusted: the inventory, the playbooks, `~/.ssh/config`, the host-local
additions, and the command line. A target host is the operator's too, but its output is data: the
runner shows it in the operator's terminal and parses its event report.

In scope:

- **A target that affects the operator's machine** beyond what the runner documents: output that
  takes control of the operator's terminal past the escape-sequence filtering, or an event report or
  a `get` that makes `playbash` write outside the paths the operator named or run a command locally.
- **The `--sudo` password reaching anything but a target's own `sudo` or `doas`**: a log, a file, a
  host's displayed output, or another host than the one it was sent for.
- **A run that acts beyond what its command names**: a file staged, copied, or removed outside
  `~/.cache/playbash-staging` and the paths given to `put` and `get`, or a command run on a host the
  targets don't include.

## Out of scope

- **What a playbook does.** A playbook runs with its user's rights on the target by design, and the
  operator writes or chooses it. That includes the bundled examples, which run package managers.
  With `--sudo`, it includes what a playbook does as root after `sudo` accepts the password, and a
  program on the target that poses as `sudo` to get it. Don't run a playbook or a utility that you
  don't trust, least of all with `--sudo`.
- **The breadth of a passwordless sudo or doas rule.** A rule that allows a command with any
  arguments lets that command run a root shell; the wiki's
  [sudo and doas guide](https://github.com/uhop/playbash/wiki/Passwordless-sudo-and-doas) names each
  command line exactly, and a broader rule is the operator's choice.
- **Input the operator controls**: a crafted inventory, playbook, or local-additions file, or a
  command-line argument, which run with the operator's rights already.
- **A target that floods output or never finishes.** The operator cancels the run with Ctrl-C.
- **Raw logs.** A log under `~/.cache/playbash/runs` keeps a host's output byte for byte, escape
  sequences included; `playbash log` shows it filtered, and the documentation says not to print a
  log with `cat`.

## Scoring

`playbash` binds no network stack: it connects out over SSH to hosts its operator lists, so a
vulnerability reached through a target's output or files scores `AV:L` in the base score, and how
far a deployment exposes its targets belongs to the operator's environmental metrics. A report filed
with `AV:N` is rescored, and its finding still counts.

## Hardening already shipped

- The live view and `playbash log` remove terminal escape sequences other than colors.
- Host, group, and playbook names are checked against a fixed character set, and paths in a remote
  command line are quoted.
- Every SSH call runs with `BatchMode=yes`, so no SSH prompt reaches a host's output.
- The `--sudo` password stays in memory: a run types it only while a host's `sudo` or `doas` waits
  for it, and `put` and `get` hand it to that host's `sudo -S` on standard input.
- Staged files are written through a temporary file and a rename, and compared by SHA-256 before
  each run.

Published advisories are listed on the
[security advisories page](https://github.com/uhop/playbash/security/advisories).

## Supported versions

Fixes are released against the latest published version. Upgrade to the latest `playbash` release
before reporting.

## Disclosure process

- We aim to acknowledge a report within a few business days.
- We work to a coordinated-disclosure timeline, up to 90 days by default, and keep you updated on
  the progress toward a fix.
- With your permission, we credit reporters in the release notes and the advisory, and we request a
  CVE through GitHub's CNA when the advisory is published.
