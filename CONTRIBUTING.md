# Contributing to playbash

Thank you for your interest in contributing.

## Discuss significant changes first

Every significant change starts as a conversation. Before you write code, open an
[issue](https://github.com/uhop/playbash/issues) that describes the problem and the change you
propose, and wait for a maintainer to approve it explicitly. A pull request for a significant change
that wasn't discussed and approved first isn't merged, and may be closed without review.

A significant change is anything beyond a small fix: a new feature or option, a change to the
command line or to documented behavior, a new dependency, a refactor, or a change to the build, the
tests, or CI. Small fixes can go straight to a pull request: a typo, a broken link, or a bug fix of
a few lines with a test that fails without it.

The discussion saves your time as much as ours: a change that doesn't fit the project is cheaper to
turn down before it is written. Approval covers the plan you described, and the pull request is
still reviewed against it.

To report a security vulnerability, don't use a public issue: follow [SECURITY.md](./SECURITY.md).

### What a change has to fit

Read the README and the [wiki](https://github.com/uhop/playbash/wiki) first: they say what playbash
is for and how it is meant to be used.

- **The project's purpose.** playbash runs bash playbooks on the hosts its operator lists, over SSH,
  with nothing installed on them, and summarizes what the playbooks report. A change that takes it
  outside that purpose, or that serves one fleet's special needs, belongs in a fork you maintain
  yourself. The license allows it, and for a special need it is the better path.
- **The cost of keeping it.** A merged change is maintained here from then on, by the maintainer:
  its author rarely comes back to fix what turns up later. Each feature also grows the command line
  and the documentation every user has to learn. A change has to be worth that cost, and a feature
  can be declined for that reason alone.
- **The targets it runs on.** The remote side runs under bash 3.2, the bash a Mac ships, and the
  command lines sent over SSH run under the target's login shell, zsh on a stock Mac. A change to
  `remote/`, `examples/`, or a remote command line keeps to both.
- **One concern per pull request.** A pull request that mixes several changes goes back to its
  author to be split.

## Setup

```bash
git clone https://github.com/uhop/playbash.git
cd playbash
npm install
```

`playbash` needs Node.js 22.15 or later, `ssh`, `tar`, and `python3`. The suite runs on Linux and
macOS; zsh, where installed, adds the checks for a host whose login shell is zsh.

## Development workflow

Run the suite and the formatting check before you open a pull request:

```bash
npm test
npm run lint
```

`npm test` runs `tests/run-tests.sh` in an isolated `HOME`, with a stub `ssh` and fake hosts: it
contacts no real host and runs no real package manager. `npm run lint:fix` formats the files with
Prettier.

To run the checkout as the `playbash` command, link it:

```bash
npm link
```

## License

This project is distributed under the [BSD-3-Clause license](./LICENSE). External contributions are
accepted only under licenses compatible with BSD-3-Clause; submissions under fundamentally
incompatible licenses can't be merged.

## AI agents

If you are an AI coding agent, see [AGENTS.md](./AGENTS.md) for the project's conventions, commands,
and architecture.
