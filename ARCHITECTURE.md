# Architecture

playbash is a Node.js command (`bin/playbash`) with internal modules in `src/`, a remote side in
`remote/` that every run stages on its hosts, and example playbooks in `examples/`. It ships as
written, with an empty `dependencies`. For the reasons behind each part, see
`dev-docs/playbash-design.md`.

## Project layout

```
bin/
  playbash            # argument parsing and dispatch
src/
  runner.js           # execution pipeline: spawn, tee, stuck detection, Ctrl-C, fan-out, sidecar fetch
  staging.js          # staging the remote side and pushed playbooks into ~/.cache/playbash-staging
  playbooks.js        # a playbook name on this machine: the user's copy, else the bundled example
  inventory.js        # inventory loading, group arithmetic, target resolution, self detection
  output.js           # what a run prints: the stream, colors, escapes, lines
  render.js           # live rectangle, status board
  sidecar.js          # JSON-lines events: parsing, per-host summary, cross-host aggregation
  transfer.js         # put and get, over ssh or a local sh for @self
  commands.js         # list, hosts, log, the hidden completion helpers, --bash-completion
  logs.js             # the run logs: listing and measuring them
  doctor.js           # playbash doctor: operator environment and per-host checks
  capabilities.js     # per-host zstd probe and its cache
  host-cache.js       # what playbash remembers about a host, a JSON file each
  paths.js            # path constants; finds remote/, examples/, completion.bash beside itself
  shell-escape.js     # quoting for remote command lines
  subprocess.js       # short-lived subprocess helper
  ssh-errors.js       # why ssh could not reach a host, from what it printed
  errors.js           # die(): exit with a message
  completion.bash     # bash completion, printed by --bash-completion
remote/
  playbash-wrap.py    # PTY wrapper a run starts on its host
  playbash.sh         # helper library a playbook sources: events, sections, local additions
  playbash-pkg.sh     # package-manager steps: upgrade, clean, reboot check
examples/             # daily, weekly, clean, hello, sample
tests/
  run-tests.sh        # the suite
dev-docs/
  playbash-design.md  # design notes
```

## Module dependency graph

```
bin/playbash ── runner, commands, transfer, inventory, output, doctor, paths, errors
runner ──────── output, render, sidecar, staging, playbooks, paths, shell-escape, ssh-errors, subprocess, errors
staging ─────── runner (registerChild, read at call time), capabilities, host-cache, output, playbooks, paths, shell-escape
transfer ────── runner, staging, capabilities, output, shell-escape, errors
doctor ──────── capabilities, inventory, logs, playbooks, paths, output, shell-escape, ssh-errors, subprocess
commands ────── inventory, logs, playbooks, paths, output, errors
capabilities ── staging (sshRun), host-cache
logs ────────── paths
playbooks ───── paths
sidecar ─────── output
render ──────── output
inventory ───── errors
```

`staging` and `runner` import each other, the one cycle; `staging` reads `registerChild` only when a
function runs, which ESM allows.

## One remote run

1. `bin/playbash` resolves the targets (`inventory.js`), drops this machine unless the list names
   `@self`, and probes each host's reach.
2. `prepareRemoteJob` (`runner.js`) stages the wrapper, the helper, and the package-manager steps
   with one SHA-256 probe and uploads what differs (`stageLibs`).
3. The run's command line checks that the host has the playbook (`~/.local/bin/playbash-NAME`) and
   starts the wrapper on it. A host without it answers a "not here" line, and the runner pushes this
   machine's copy (`findPlaybook`, `stagePlaybookFiles`) and runs again.
4. The wrapper allocates a PTY on the host; the runner streams its output to the screen and a log,
   watches for password prompts, and forwards Ctrl-C to the running section.
5. After the playbook exits, the runner fetches its JSON-lines report and prints the summary.

An `@self` run takes the same steps through a local `sh` in place of ssh (`localAttempt`). It copies
the staged files itself, and its playbook is this machine's, so nothing is pushed.

## Tests

`tests/run-tests.sh` links the checkout into an isolated `HOME`, as npm links a package's `bin`, and
puts a stub `ssh` on `PATH` that plays each host in a folder of its own. It touches only fake hosts:
the package-manager steps run against stub managers and a stub `sudo`.
