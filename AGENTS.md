# playbash — AI Agent Rules

## Project identity

playbash is an ESM Node.js command-line tool that runs bash playbooks on many hosts over SSH, with a
live view of each host's output, a log per host, and one summary of the events playbooks report. The
user-facing surface is the `playbash` command (`bin/playbash`), the helper library a playbook
sources (`remote/playbash.sh`), the package-manager steps (`remote/playbash-pkg.sh`), and the
bundled example playbooks (`examples/`). The `src/` modules are internal. It runs on Linux and
macOS, as the operator machine and as targets; Windows is out of scope.

## Critical rules

- **ESM-only.** Imports carry `.js` extensions: `import {die} from './errors.js'`.
- **No dependencies.** `dependencies` stays empty; Node's standard library, `ssh`, `tar`, and
  `python3` on the targets are the whole runtime. `engines.node` is `>=22.15.0` because
  `src/staging.js` imports `node:zlib`'s zstd functions by name.
- **Plain JavaScript, shipped as written.** The package is a command with no importable API, so it
  has no build step, TypeScript, or `.d.ts` files.
- **The remote side runs under bash 3.2.** `remote/playbash.sh`, `remote/playbash-pkg.sh`, and
  `examples/*` run on a Mac's `/bin/bash`: no `declare -g`, associative arrays, `${var,,}`,
  `mapfile`, or other bash 4 features. `tests/run-tests.sh` checks the helper through `/bin/bash`,
  and CI's macOS job runs the whole suite under it.
- **Command lines sent over SSH run under the target's login shell**, zsh on a stock Mac: keep them
  to what POSIX `sh` and zsh both read, with no globs and no reliance on word splitting. The suite
  sends them to a fake zsh host where zsh is installed.
- **The package-manager command lines are fixed.** `remote/playbash-pkg.sh` runs exactly the lines
  passwordless sudo and doas rules name (`apt update`, `apt upgrade -y`, …); the suite pins them,
  and the wiki's sudo and doas guide lists them. Change one only together with both.
- **Change a test expectation only once you know why it changed.**

## Code style

- Prettier: 100-character width, single quotes, no bracket spacing, no trailing commas, arrow parens
  "avoid", `proseWrap: "always"`.
- 2-space indentation (`.editorconfig`).
- Every staged file is written through a temporary file and a rename (`receiveCommand` in
  `src/staging.js`, `stageLocalLibs`), so a run that starts meanwhile never reads half a file.
- **No comments that narrate the code.** Comment only the _why_, as the shortest possible marker: a
  non-trivial decision or constraint, a reference for a non-trivial algorithm, or JSDoc when
  requested. Strip narrating comments in files you edit.

## Architecture quick reference

- **`bin/playbash`**: argument parsing and dispatch; reads its version and home page from
  `package.json`; `--libs` prints `REMOTE_DIR` (`src/paths.js`), so a script outside a run sources
  the package's helper.
- **`src/runner.js`**: the execution pipeline (spawning, the stuck-on-input detector, Ctrl-C
  handling, the remote command lines, fan-out, and the sidecar fetch).
- **`src/staging.js`**: staging into `~/.cache/playbash-staging` on a host. Every run probes and
  uploads the wrapper, the helper, and the package-manager steps (`LIB_FILES`), and pushes a
  playbook the host lacks; `@self` stages the same files on this machine.
- **`src/playbooks.js`**: what a playbook name means here, the user's `~/.local/bin/playbash-NAME`,
  else the bundled `examples/NAME`.
- **`src/paths.js`**: path constants; the package finds `remote/`, `examples/`, and
  `completion.bash` beside itself through `import.meta.url`.
- **`src/inventory.js`**: loading `~/.config/playbash/inventory.json`, group arithmetic, target
  resolution, self detection.
- **`src/output.js`**: what a run prints: where it goes, its colors, the escapes a host's text may
  keep, and its lines.
- **`src/render.js`**, **`src/sidecar.js`**: the live rectangle and status board; parsing and
  summarizing the JSON-lines events playbooks write.
- **`src/transfer.js`**: `put` and `get`; **`src/doctor.js`** — `playbash doctor`;
  **`src/commands.js`** — `list`, `hosts`, `log`, and the hidden completion helpers.
- **`remote/playbash-wrap.py`**: the PTY wrapper a run starts on the host.

## Verification commands

- `npm test`: the suite, `tests/run-tests.sh`: an isolated `HOME`, a stub `ssh`, fake hosts, and
  stub package managers, so it touches no real host.
- `npm run lint`: check formatting with Prettier.
- `npm run lint:fix`: fix formatting with Prettier.

Before handing over a change, run `npm test` and `npm run lint`, on Node 22 as well as the latest
Node when the change touches the runner.

## Releasing

This project follows the `/release-prep` checklist and adds one step after `npm publish`: the
Homebrew formula. `Formula/playbash.rb` in
[`uhop/homebrew-tap`](https://github.com/uhop/homebrew-tap) pins one npm tarball by `url` and
`sha256`. Until both change, `brew install` and `brew upgrade` give the previous version with no
warning.

After the maintainer publishes `X.Y.Z`:

1. Download the tarball, compare it with the registry's checksum, and print its URL and hash. After
   a publish, `npm view` can print the URL minutes before the tarball stops answering 404: repeat
   the block until it prints both.

   ```bash
   V=X.Y.Z
   T=$(mktemp -d)/playbash.tgz
   curl -fsSL -o "$T" "$(npm view "playbash@$V" dist.tarball)" &&
     [ "sha512-$(openssl dgst -sha512 -binary "$T" | openssl base64 -A)" = "$(npm view "playbash@$V" dist.integrity)" ] &&
     npm view "playbash@$V" dist.tarball &&
     shasum -a 256 "$T"
   ```

2. In a checkout of the tap, set `url` and `sha256` in `Formula/playbash.rb` to that URL and hash.
3. From the root of that checkout, test the formula through a throwaway tap. If playbash is already
   installed through Homebrew, run `brew uninstall playbash` first and reinstall it afterward:
   Homebrew refuses a copy from a second tap.

   ```bash
   brew tap-new uhop/scratch --no-git
   cp Formula/playbash.rb "$(brew --repository uhop/scratch)/Formula/"
   brew install --build-from-source uhop/scratch/playbash
   brew test uhop/scratch/playbash
   brew audit --strict --formula uhop/scratch/playbash
   brew uninstall uhop/scratch/playbash
   brew untap uhop/scratch
   ```

   Check that `brew install` reports `X.Y.Z`. The formula's own test takes the version from `url`,
   so it also passes on a formula left at the old version.

4. Leave the tap's change for the maintainer to commit and push. The release is complete when the
   formula on GitHub names `X.Y.Z`:

   ```bash
   gh api repos/uhop/homebrew-tap/contents/Formula/playbash.rb --jq '.content|@base64d' | grep url
   ```

## File layout

- Command: `bin/playbash`
- Internal source: `src/`
- Remote side, staged to every host: `remote/`
- Bundled example playbooks: `examples/` (`daily`, `weekly`, `clean`, `hello`, `sample`)
- Tests: `tests/run-tests.sh`
- Design notes: `dev-docs/playbash-design.md`
- Wiki docs: `wiki/` (git submodule)

## When reading the codebase

- Start with `ARCHITECTURE.md` for the module map, then `dev-docs/playbash-design.md` for why each
  part works as it does.
- `src/runner.js` is the center: read `prepareRemoteJob` and `runHost` to follow one host's run.
- The wiki in `wiki/` holds the user documentation.
