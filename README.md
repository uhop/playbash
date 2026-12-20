# playbash [![NPM version][npm-img]][npm-url]

[npm-img]: https://img.shields.io/npm/v/playbash.svg
[npm-url]: https://npmjs.org/package/playbash

`playbash` runs bash playbooks on many hosts over SSH. It shows each host's output live, keeps a log
for each host, and ends with one summary of what needs your attention, such as a reboot or a failed
step. A target needs only SSH, bash, and Python 3, and a playbook stays a plain bash script that you
can run by hand.

Why it might be for you:

- **Routine updates without Ansible.** `playbash run all daily` upgrades every package manager each
  host has (apt, dnf, zypper, pacman, apk, Homebrew, the Mac App Store, Flatpak, Snap, and macOS
  software updates) and reports the reboots they wait for. The `daily`, `weekly`, and `clean`
  playbooks ship with the package.
- **Plain bash.** A playbook is a script with sections. A failed section fails the run without
  stopping the rest, and events such as "reboot required" reach the summary.
- **No installs on targets.** Each run copies its helper files to the host, so a machine that
  playbash reached once can also run a playbook by hand.
- **Your SSH setup.** Users, ports, keys, and jump hosts come from `~/.ssh/config`, and a shared SSH
  connection keeps runs quick.

## Install

```bash
npm install -g playbash
```

If you switch Node.js versions with a tool such as nvm, install it with Homebrew instead, since a
global npm package belongs to one Node.js version:

```bash
brew install uhop/tap/playbash
```

`playbash` needs Node.js 22.15 or later, `ssh`, and `tar` on the machine you run it from, and bash
(3.2 or later, so the bash every Mac ships works) and Python 3 on each target. It runs on Linux and
macOS.

## Quick start

1. List your hosts in `~/.config/playbash/inventory.json`. A name is an SSH host, so `~/.ssh/config`
   supplies its user, port, and key:

   ```json
   {"all": ["web1", "web2", "db1"], "db1": "db1.example.com"}
   ```

2. Check your setup and every host's reach:

   ```bash
   playbash doctor
   ```

3. Let each target run its package updates without a password, as the
   [sudo and doas guide](https://github.com/uhop/playbash/wiki/Passwordless-sudo-and-doas)
   describes, or add `--sudo` to type the password once per run.

4. Run the bundled `daily` playbook on every host:

   ```bash
   playbash run all daily
   ```

5. Make it yours: copy the example to `~/.local/bin/playbash-daily` and edit it. Your copy wins over
   the bundled one, and playbash pushes it to a host that has none of its own:

   ```bash
   cp "$(playbash --libs)/../examples/daily" ~/.local/bin/playbash-daily
   ```

## Usage

Every command takes its targets first: a comma-separated list of hosts and groups from the
inventory, `-name` to remove one, and `@self` for this machine.

| Command                                         | What it does                                          |
| ----------------------------------------------- | ----------------------------------------------------- |
| `playbash run TARGETS PLAYBOOK`                 | Run a playbook by name, or a script or folder by path |
| `playbash push TARGETS SCRIPT`                  | Upload a script or folder and run it                  |
| `playbash debug TARGETS PLAYBOOK`               | Run with all output and every event shown             |
| `playbash exec TARGETS -- COMMAND`              | Run one command on every target                       |
| `playbash put TARGETS LOCAL_PATH [REMOTE_PATH]` | Copy a file or folder to the targets                  |
| `playbash get TARGETS REMOTE_PATH [LOCAL_PATH]` | Copy a file or folder from the targets                |
| `playbash list`                                 | List the playbooks this machine can run               |
| `playbash hosts`                                | List the inventory's hosts and groups                 |
| `playbash log [HOST] [PLAYBOOK]`                | Show a run's log, with its terminal escapes removed   |
| `playbash doctor`                               | Check this machine's setup and every host's reach     |

A playbook name looks for `~/.local/bin/playbash-NAME` on the target first. Where the target has
none, playbash pushes this machine's copy: yours in `~/.local/bin`, or else the bundled example of
that name.

## Write a playbook

A playbook sources the helper that every run stages, and runs its steps as sections:

```bash
#!/usr/bin/env bash
set -euCo pipefail
source "${PLAYBASH_LIBS:-$HOME/.cache/playbash-staging}/playbash.sh"

playbash_section backup  rsync -a /srv/data/ /backup/data/
playbash_section prune   find /backup/logs -mtime +30 -delete

if [ -e /var/run/reboot-required ]; then
  playbash_reboot "kernel updated"
fi

playbash_section_report
```

Each section prints its name as a heading, and one that fails leaves the rest running.

A script that `playbash` doesn't run, such as a cron job or a maintenance command, sources the
helper from the installed package: `. "$(playbash --libs)/playbash.sh"`.

For the helper's functions, the package-manager steps the bundled playbooks use, and per-host
additions, see [Playbooks](https://github.com/uhop/playbash/wiki/Playbooks).

## Documentation

Full documentation is in the **[wiki](https://github.com/uhop/playbash/wiki)**: browse the
[index](https://github.com/uhop/playbash/wiki/Home), or
[search it](https://uhop.github.io/wiki-search/app/?wiki=uhop/playbash). Start with
[Usage](https://github.com/uhop/playbash/wiki/Usage) for every command and option,
[Playbooks](https://github.com/uhop/playbash/wiki/Playbooks) for writing them, and the
[sudo and doas guide](https://github.com/uhop/playbash/wiki/Passwordless-sudo-and-doas) for
unattended updates.

## Release notes

- 4.3.0 _Live views that fit the terminal, hosts in the order that you type them, and `--asc` and
  `--desc`. Breaking: one Ctrl-C ends a playbook that you run by hand._
- 4.2.0 _Fixed the `--sudo` password showing in the output and the log. `daily` on a Mac goes on
  past a macOS update, and a failed section shows its last lines._
- 4.1.0 _Fixed `get` emptying a local file when the host doesn't have that file. Section headings,
  and plain, complete output in a file or a pipe. Breaking: the summary moved to standard output._
- 4.0.0 _First release as a package of its own: installs from npm, ships `daily`, `weekly`, and
  `clean` playbooks for every common package manager, and needs nothing installed on targets.
  Breaking: a stricter inventory name rule and a new default path for the helper._

For the details and the earlier versions, see the
[release notes](https://github.com/uhop/playbash/wiki/Release-notes).

## License

BSD-3-Clause
