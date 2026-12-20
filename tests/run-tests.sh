#!/usr/bin/env bash
# run-tests.sh — playbash's inventory (the `all` group, group arithmetic, and the refusal
# of every name the inventory does not list), put and get on @self, a path pushed to
# @self, host-local additions (playbash_local and doctor's check), and Ctrl-C (the section
# trap, the wrapper's SIGUSR1, the board's choice of host, and the run without a terminal),
# what the live views draw, the wrapper's pager settings, the staging of the helper and the wrapper, and the files
# the package finds beside itself.
#
# Links the checkout's playbash into an isolated HOME, as npm links a package's bin, with
# its own inventory and ssh config, and puts a stub ssh first on PATH that logs every call,
# so a refused host is proven never to be contacted.
#
# Exit 0 on all-green, 1 on any failure.

set -euCo pipefail

source_dir="$(readlink -f "$(dirname "$(readlink -f "$0")")/..")"
src="$source_dir/src"
libs="$source_dir/remote"
work=$(mktemp -d)
trap 'cd / && command rm -rf "$work"' EXIT

export HOME="$work/home"
mkdir -p "$HOME/.local/bin" "$HOME/.config/playbash" "$HOME/.ssh" "$work/bin"
ln -s "$source_dir/bin/playbash" "$HOME/.local/bin/playbash"
printf '#!/bin/sh\necho "$*" >>"%s/ssh.log"\nexit 1\n' "$work" >"$work/bin/ssh"
chmod +x "$work/bin/ssh"
export PATH="$work/bin:$PATH"
printf 'Host a\nHost b\nHost cloud\n  User ec2-user\nHost other\n' >"$HOME/.ssh/config"
self_name=$(node -p 'require("os").hostname()')

inventory() { printf '%s\n' "$1" >|"$HOME/.config/playbash/inventory.json"; }
playbash() { "$HOME/.local/bin/playbash" "$@" 2>|"$work/stderr" | sed 's/\x1b\[[0-9;]*m//g'; }
js() {
  node --input-type=module -e "
    import {loadInventory, resolveTargets} from '$src/inventory.js';
    const inv = loadInventory();
    $1
  " 2>|"$work/stderr"
}
resolve() { js "console.log(resolveTargets('$1', inv).map(t => t.name).join(','));"; }
addresses() { js "console.log(resolveTargets('$1', inv).map(t => t.address).join(','));"; }
load() { js "console.log('loaded');"; }
complete_targets() {
  PATH="$HOME/.local/bin:$PATH" bash -c \
    'source "$1"; __playbash_complete_targets "$2"; printf "%s\n" "${COMPREPLY[@]}"' \
    _ "$src/completion.bash" "$1"
}

pass=0
fail=0
check() {
  local label=$1
  shift
  if "$@"; then
    printf '  ok   %s\n' "$label"
    pass=$((pass + 1))
  else
    printf '  FAIL %s\n' "$label"
    fail=$((fail + 1))
  fi
}
fails() { if "$@" >/dev/null; then return 1; fi; }
has_line() { grep -qxF -- "$2" <<<"$1"; }
lacks_line() { ! grep -qxF -- "$2" <<<"$1"; }
matches() { grep -qE -- "$2" <<<"$1"; }
said() { grep -qF -- "$1" "$work/stderr"; }
not_said() { ! grep -qF -- "$1" "$work/stderr"; }
showed() { grep -qF -- "$1" "$work/stdout"; }
not_showed() { ! grep -qF -- "$1" "$work/stdout"; }
# Runs a command, keeps what it prints in $work/stdout and $work/stderr, and prints its stdout.
kept() {
  local rc=0
  "$@" >|"$work/stdout" 2>|"$work/stderr" || rc=$?
  cat "$work/stdout"
  return "$rc"
}
no_ssh() { [[ ! -e $work/ssh.log ]]; }
section() { awk -v head="$2" '$0 == head { on = 1; next } /^[^ ]/ { on = 0 } on' <<<"$1"; }
# Not every Mac has `timeout`; an alarm set there outlives exec.
alarm='import os, signal, sys; signal.alarm(60); os.execvp(sys.argv[1], sys.argv[1:])'
time_limit() { if command -v timeout >/dev/null; then timeout 60 "$@"; else python3 -c "$alarm" "$@"; fi; }

printf '=== groups ===\n'
inventory '{"linux": ["a", "b"], "mac": ["m"], "all": ["linux", "mac"], "proj": ["p1", "p2"], "a": "a.example"}'
check 'all expands its groups in order' test "$(resolve all)" = a,b,m
check 'another group resolves the same way' test "$(resolve proj)" = p1,p2
check 'a host entry sets the address, a bare name is its own' test "$(addresses a,b)" = a.example,b

printf '=== arithmetic ===\n'
inventory '{"all": ["a", "b", "c"], "first": ["-b", "all"], "last": ["all", "-b"]}'
check 'a removal applies wherever it stands' test "$(resolve first)" = a,c
check 'the same at the end' test "$(resolve last)" = a,c
check 'the command line removes the same way' test "$(resolve all,-b)" = a,c
inventory '{"later": ["all", "-odd"], "all": ["odd", "even"], "odd": ["a", "c"], "even": ["b"]}'
check 'a group refers to groups in any file order' test "$(resolve later)" = b
check 'removing a group removes its hosts' test "$(resolve all,-odd)" = b
inventory '{"all": ["x"], "x": ["y"], "y": ["x"]}'
check 'a cycle is an error' fails load
check 'the error names the cycle' said 'cycle: x → y → x'
inventory '{"all": ["a", "-zz"]}'
check 'removing an unknown name is an error' fails load
check 'the error names it' said 'group "all" removes "zz", which is neither a host nor a group'

printf '=== inventory rules ===\n'
inventory '{"linux": ["a"], "b": "b"}'
check 'an inventory needs no all group' test "$(load)" = loaded
check 'and its names resolve' test "$(resolve linux,b)" = a,b
inventory '{"all": ["a"], "cloud": {"address": "cloud", "managed": false}}'
check '"managed" is an error' fails load
check 'the error says why' said 'has "managed", which playbash no longer reads'
inventory '{"all": ["a", "@self"]}'
check '@self in a group is an error' fails load
check 'the error says where @self works' said '@self works on the command line only'
inventory '{"all": ["a"], "b": {"address": "b.example"}}'
check 'the object form of a host entry still works' test "$(addresses b)" = b.example
inventory '{"all": ["web 1"]}'
check 'a name with a space is an error' fails load
check 'the error gives the rule' said 'a name holds only letters, digits'
inventory '{"all": [".."]}'
check 'so is a name of dots, which would be a log folder'"'"'s parent' fails load
inventory '{"x;y": "x.example"}'
check 'and a host key with a shell character' fails load
inventory '{"all": ["web-1.example_2", "_db"]}'
check 'letters, digits, ".", "_", and "-" are fine' test "$(resolve all)" = web-1.example_2,_db

printf '=== names outside the inventory ===\n'
inventory '{"linux": ["a", "b"], "all": ["linux"]}'
check 'exec on an ssh alias is refused' fails playbash exec cloud true
check 'the refusal names the inventory' said '"cloud" is not in the inventory'
check 'put on one is refused' fails playbash put other /etc/hostname
check 'for the same reason' said '"other" is not in the inventory'
check 'removing an unknown name is refused' fails playbash exec all,-zz true
check 'by name' said '"zz" is not in the inventory'
check 'nothing was contacted' no_ssh

printf '=== self ===\n'
inventory "{\"all\": [\"a\", \"$self_name\"]}"
check '@self is this machine by hostname' test "$(resolve @self)" = "$self_name"
check 'its address is localhost even when all lists it' test "$(addresses all,@self)" = a,localhost
check 'without @self the listed address stays' test "$(addresses all)" = "a,$self_name"
check '-@self removes it again' test "$(resolve all,@self,-@self)" = a
check '--self is refused' fails playbash exec all --self true
check 'the error points at @self' said 'add @self to the target list'

printf '=== hosts and completion ===\n'
inventory '{"linux": ["a", "b"], "all": ["linux"], "proj": ["p1"]}'
out=$(playbash hosts)
check 'the hosts come first, with their addresses' matches "$(head -1 <<<"$out")" '^a +a *$'
check 'all of them in one list' has_line "$(sed 's/ *$//' <<<"$out")" 'p1  p1'
check 'all marks no host' bash -c '! grep -q "not in all" <<<"$1"' _ "$out"
check 'a group shows its hosts when they differ' matches "$(section "$out" 'groups:')" '^  all +linux  → a, b$'
check 'ssh aliases are not listed' bash -c '! grep -q "ssh aliases" <<<"$1"' _ "$out"
out=$(playbash __complete-targets)
check 'completion lists @self, the groups, and every host' \
  bash -c 'for n in @self all linux proj a b p1; do grep -qxF -- "$n" <<<"$1" || exit 1; done' _ "$out"
check 'completion leaves ssh aliases out' lacks_line "$out" other
check 'tab after a comma completes an addition' test "$(complete_targets linux,pr)" = linux,proj
check 'tab after a - completes a removal' test "$(complete_targets all,-li)" = all,-linux

printf '=== put and get on @self ===\n'
inventory '{"all": ["a"]}'
command rm -f "$work/ssh.log"
mkdir -p "$work/src/sub"
printf 'one\n' >"$work/src/f.txt"
chmod 640 "$work/src/f.txt"
printf 'two\n' >"$work/src/sub/g.txt"
mode_of() { command ls -ln "$1" 2>/dev/null | cut -c1-10; }
playbash put @self "$work/src/f.txt" "$work/out/put/f.txt" >/dev/null || true
check 'put to @self writes the file' cmp -s "$work/src/f.txt" "$work/out/put/f.txt"
check 'with its mode' test "$(mode_of "$work/out/put/f.txt")" = -rw-r-----
playbash put @self "$work/src" "$work/out/put-dir" >/dev/null || true
check 'and a directory' cmp -s "$work/src/sub/g.txt" "$work/out/put-dir/sub/g.txt"
playbash get @self "$work/src/f.txt" "$work/out/got.txt" >/dev/null || true
check 'get from @self reads the file' cmp -s "$work/src/f.txt" "$work/out/got.txt"
check 'with its mode too' test "$(mode_of "$work/out/got.txt")" = -rw-r-----
playbash get @self "$work/src" "$work/out/got-dir" >/dev/null || true
check 'and a directory' cmp -s "$work/src/sub/g.txt" "$work/out/got-dir/sub/g.txt"
check 'none of it went over ssh' no_ssh
playbash put a,@self "$work/src/f.txt" "$work/out/fan.txt" >/dev/null || true
check 'in a fan-out @self is written too' cmp -s "$work/src/f.txt" "$work/out/fan.txt"
check 'and only the other host goes over ssh' bash -c 'grep -q " a " "$1" && ! grep -q localhost "$1"' _ "$work/ssh.log"
# --sudo reads its password from /dev/tty, so drive the transfer module directly; the stub
# sudo wants -k (no cached ticket skipping the read) and takes the password line itself.
printf '#!/bin/sh\n[ "$1" = -k ] && [ "$2" = -S ] || { echo "stub sudo: $*" >&2; exit 2; }\nshift 2\nIFS= read -r pw\necho "$pw" >>"%s/sudo.log"\nexec "$@"\n' "$work" >"$work/bin/sudo"
chmod +x "$work/bin/sudo"
transfer() {
  node --input-type=module -e "
    import {cmdGet, cmdPut} from '$src/transfer.js';
    const validated = {targets: [{name: 'me', address: 'localhost', isSelf: true}],
      offline: new Map(), parallelLimit: 1};
    $1
  " 2>|"$work/stderr"
}
transfer "await cmdPut(validated, '$work/src/f.txt', '$work/out/sudo/f.txt', 'pw');" || true
check 'put --sudo to @self writes the file intact' cmp -s "$work/src/f.txt" "$work/out/sudo/f.txt"
transfer "await cmdGet(validated, '$work/src/f.txt', '$work/out/sudo-got.txt', 'pw');" || true
check 'get --sudo from @self reads it intact' cmp -s "$work/src/f.txt" "$work/out/sudo-got.txt"
check 'sudo took the password each time' test "$(command paste -sd, "$work/sudo.log" 2>/dev/null)" = pw,pw,pw

printf '=== host-local additions ===\n'
# A playbook in the fleet's shape, run directly against the source playbash.sh; each step
# appends its name to steps.log, and the run's events go to report.jsonl.
local_dir="$HOME/.config/playbash/local"
mkdir -p "$work/pb" "$local_dir"
make_playbook() {
  printf '%s\n' '#!/usr/bin/env bash' 'set -euCo pipefail' \
    'source "$PLAYBASH_LIBS/playbash.sh"' \
    'playbash_section first sh -c "echo first >>\"$STEPS\""' \
    "playbash_local ${2-}" \
    'playbash_section last sh -c "echo last >>\"$STEPS\""' \
    'playbash_section_report' >|"$work/pb/$1"
  chmod +x "$work/pb/$1"
}
run_playbook() {
  command rm -f "$work/steps.log" "$work/report.jsonl"
  local rc=0
  PLAYBASH_LIBS="$libs" STEPS="$work/steps.log" \
    PLAYBASH_REPORT="$work/report.jsonl" "$work/pb/$1" >/dev/null 2>&1 || rc=$?
  echo "$rc"
}
steps() { command paste -sd, "$work/steps.log" 2>/dev/null; }
event() { grep -qF -- "$1" "$work/report.jsonl" 2>/dev/null; }
make_playbook playbash-daily
check 'without a local file the playbook runs as is' test "$(run_playbook playbash-daily)" = 0
check 'first and last only' test "$(steps)" = first,last
check 'and no local event' bash -c '! grep -q "local additions" "$1" 2>/dev/null' _ "$work/report.jsonl"
printf '%s\n' 'playbash_section extra sh -c "echo extra >>\"$STEPS\""' >|"$local_dir/daily.sh"
check 'daily.sh joins playbash-daily' test "$(run_playbook playbash-daily)" = 0
check 'at the point the playbook calls it' test "$(steps)" = first,extra,last
check 'and the run names the file' event "\"target\":\"$local_dir/daily.sh\""
printf '%s\n' 'playbash_section extra false' >|"$local_dir/daily.sh"
check 'a failed section in it fails the run' test "$(run_playbook playbash-daily)" = 1
check 'after the rest ran' test "$(steps)" = first,last
check 'under its own section name' event 'section failures: extra'
printf '%s\n' 'if then fi (' >|"$local_dir/daily.sh"
check 'a file that does not parse fails the run' test "$(run_playbook playbash-daily)" = 1
check 'without stopping it' test "$(steps)" = first,last
check 'and says why' event 'local additions skipped: syntax error'
printf '%s\n' 'false' 'echo after >>"$STEPS"' 'false' >|"$local_dir/daily.sh"
check 'a bare failing command does not stop the playbook' test "$(run_playbook playbash-daily)" = 1
check 'nor the file' test "$(steps)" = first,after,last
check 'and counts as the section local' event 'section failures: local'
check 'which the summary can show' event '"msg":"local additions failed (exit 1)","kind":"section"'
printf '%s\n' 'playbash_section extra sh -c "echo extra >>\"$STEPS\""' >|"$local_dir/check-disk.sh"
make_playbook check-disk.sh
run_playbook check-disk.sh >/dev/null
check 'a pushed check-disk.sh finds check-disk.sh' test "$(steps)" = first,extra,last
make_playbook main.sh weekly
command mv "$local_dir/check-disk.sh" "$local_dir/weekly.sh"
run_playbook main.sh >/dev/null
check 'a directory playbook passes its name' test "$(steps)" = first,extra,last
inventory '{"all": ["a"]}'
command rm -f "$local_dir"/*.sh
printf '%s\n' 'true' >|"$local_dir/daily.sh"
printf '%s\n' 'true' >|"$local_dir/weekly.sh"
out=$(playbash doctor || true)
check 'doctor lists the local additions' matches "$out" '✓ local additions +daily\.sh, weekly\.sh$'
printf '%s\n' 'if then fi (' >|"$local_dir/broken.sh"
out=$(playbash doctor || true)
check 'and fails one that does not parse' matches "$out" '✗ local additions +does not parse: broken\.sh$'
command rm -f "$local_dir"/*.sh
out=$(playbash doctor || true)
check 'with none it says so' matches "$out" '✓ local additions +none \('

printf '=== the host'"'"'s playbook first, the helper and wrapper staged every run ===\n'
# A stub ssh that plays each host: it runs the remote command here under the host's own
# HOME, so a host's own and staged copies are files the checks can look at.
mkdir -p "$work/hostbin"
printf '%s\n' '#!/bin/sh' \
  'while [ $# -gt 0 ]; do' \
  '  case $1 in -o) shift 2 ;; --) shift; break ;; -*) shift ;; *) host=$1; shift ;; esac' \
  'done' \
  'HOME="$HOSTS_DIR/$host" exec sh -c "$1"' >|"$work/hostbin/ssh"
chmod +x "$work/hostbin/ssh"
export HOSTS_DIR="$work/hosts"
greet() {
  printf '%s\n' '#!/usr/bin/env bash' "source \"\${PLAYBASH_LIBS:-\$HOME/${4:-.cache/playbash-staging}}/playbash.sh\" || exit 9" \
    "echo \"greet: $2 on \$PLAYBASH_HOST\"" "exit ${3:-0}" >|"$1/playbash-greet"
  chmod +x "$1/playbash-greet"
}
greet "$HOME/.local/bin" 'this machine'
for h in inst half failing bare bare2; do mkdir -p "$HOSTS_DIR/$h/.local/bin" "$HOSTS_DIR/$h/.local/libs"; done
# Copies a host installed the old way, which no run reads any more.
for h in inst half failing; do
  cp "$libs/playbash-wrap.py" "$HOSTS_DIR/$h/.local/libs/"
  printf '%s\n' 'echo "the old helper ran"' >|"$HOSTS_DIR/$h/.local/libs/playbash.sh"
done
# The host's own playbook keeps the old default, as the fleet's playbooks do.
greet "$HOSTS_DIR/inst/.local/bin" 'the host' 0 .local/libs
greet "$HOSTS_DIR/failing/.local/bin" 'the host' 3
inventory '{"inst": "inst", "half": "half", "failing": "failing", "bare": "bare", "bare2": "bare2", "pair": ["inst", "bare"]}'
on_hosts() {
  local cmd=$1
  shift
  (export PATH="$work/hostbin:$PATH" && kept time_limit "$HOME/.local/bin/playbash" "$cmd" -N "$@")
}
staged() { [[ -e $HOSTS_DIR/$1/.cache/playbash-staging/$2 ]]; }
same_as_package() { cmp -s "$libs/$2" "$HOSTS_DIR/$1/.cache/playbash-staging/$2"; }
out=$(on_hosts run inst greet || true)
check 'a host with the playbook runs its own copy' matches "$out" 'greet: the host on inst'
check 'with the staged helper, never the old one' bash -c '! grep -q "the old helper ran" <<<"$1"' _ "$out"
check 'the helper is staged' same_as_package inst playbash.sh
check 'and the wrapper' same_as_package inst playbash-wrap.py
check 'and the package-manager steps' same_as_package inst playbash-pkg.sh
check 'the playbook is not pushed' bash -c '! [[ -e $1 ]]' _ "$HOSTS_DIR/inst/.cache/playbash-staging/playbash-greet"
check 'and the run is not marked' not_showed '(pushed)'
{ printf '%s\n' '# changed on the host' >>"$HOSTS_DIR/inst/.cache/playbash-staging/playbash.sh"; } 2>/dev/null || true
command rm -f "$HOSTS_DIR/inst/.cache/playbash-staging/playbash-wrap.py"
out=$(on_hosts run inst greet || true)
check 'the next run still runs' matches "$out" 'greet: the host on inst'
check 'a staged helper that changed is replaced' same_as_package inst playbash.sh
check 'a staged wrapper that is gone comes back' same_as_package inst playbash-wrap.py
out=$(on_hosts run bare greet || true)
check 'a host without it gets this machine'"'"'s copy' matches "$out" 'greet: this machine on bare'
check 'pushed with the wrapper' staged bare playbash-wrap.py
check 'and marked' showed '✓ bare greet in'
check 'as pushed' showed '(pushed)'
check 'one log, the pushed run'"'"'s: the empty first one is gone' \
  test "$(find "$HOME/.cache/playbash/runs/bare/greet" -name '*.log' | wc -l)" -eq 1
out=$(on_hosts run half greet || true)
check 'old installed copies without the playbook get it pushed too' matches "$out" 'greet: this machine on half'
on_hosts run failing greet >/dev/null || true
check 'a host'"'"'s playbook that fails is a failure, not a push' showed 'exit 3'
check 'nothing pushed' not_showed '(pushed)'
on_hosts run pair greet >/dev/null || true
check 'a fan-out pushes only where it is missing' bash -c \
  'grep -q "✓ bare greet in .*(pushed)" "$1" && grep -q "✓ inst greet in" "$1" && ! grep -q "inst greet in .*(pushed)" "$1"' \
  _ "$work/stdout"
out=$(on_hosts exec bare2 -- echo exec-ran || true)
check 'exec stages the wrapper' matches "$out" 'exec-ran'
check 'the wrapper is staged' staged bare2 playbash-wrap.py
command rm -f "$HOSTS_DIR/bare2/.cache/playbash-staging/playbash-wrap.py"
out=$(on_hosts exec bare2 -- echo exec-ran || true)
check 'exec stages it again on a host that lost it' matches "$out" 'exec-ran'
check 'where it is back' staged bare2 playbash-wrap.py
out=$(unset PLAYBASH_LIBS && on_hosts run @self greet || true)
check '@self stages the helper here too' matches "$out" "greet: this machine on $self_name"
check 'the same as a host'"'"'s' cmp -s "$libs/playbash.sh" "$HOME/.cache/playbash-staging/playbash.sh"
check 'with the package-manager steps' cmp -s "$libs/playbash-pkg.sh" "$HOME/.cache/playbash-staging/playbash-pkg.sh"
out=$(unset PLAYBASH_LIBS PLAYBASH_HOST && "$HOME/.local/bin/playbash-greet" 2>&1 || true)
check 'so a hand run here finds it' matches "$out" '^greet: this machine on $'
check 'no staging left a temporary file' bash -c \
  '! find "$@" -path "*/playbash-staging/.*" | grep -q .' _ "$HOSTS_DIR" "$HOME/.cache"
check 'no host left an empty log' bash -c '! find "$1" -name "*.log" -empty | grep -q .' _ "$HOME/.cache/playbash/runs"

printf '=== doctor on hosts ===\n'
# `nopy` has no python3, `gone` has no address, and `shut` refuses the key.
mkdir -p "$work/docbin" "$work/nopy" "$HOSTS_DIR/nopy"
for t in sh bash; do ln -s "$(command -v "$t")" "$work/nopy/$t"; done
printf '%s\n' '#!/bin/sh' 'for a; do case $a in' \
  '  gone) echo "ssh: Could not resolve hostname gone: Name or service not known" >&2; exit 255 ;;' \
  '  shut) echo "me@shut: Permission denied (publickey)." >&2; exit 255 ;;' \
  '  odd) printf "\033]0;owned\007strange words\n" >&2; exit 255 ;;' \
  "  nopy) PATH='$work/nopy'; export PATH; exec '$work/hostbin/ssh' \"\$@\" ;;" \
  'esac; done' "exec '$work/hostbin/ssh' \"\$@\"" >|"$work/docbin/ssh"
chmod +x "$work/docbin/ssh"
doctor() { PATH="$work/docbin:$PATH" time_limit "$HOME/.local/bin/playbash" doctor 2>|"$work/stderr" | sed 's/\x1b\[[0-9;]*m//g'; }
mkdir -p "$HOME/.ssh/config.d"
cp "$HOME/.ssh/config" "$work/ssh-config"
printf 'Include ~/.ssh/config.d/*\n' >|"$HOME/.ssh/config"
printf 'Host inst\n' >|"$HOME/.ssh/config.d/hosts"
inventory '{"inst": "inst"}'
rc=0
out=$(doctor) || rc=$?
check 'a setup that works passes, whatever its key is called' test "$rc" = 0
check 'the host is reached' matches "$out" '✓ reachable in '
check 'with the python3 that a run needs' matches "$out" '✓ python3 [0-9]+\.[0-9]+'
check 'and nothing is said about its ssh config' bash -c '! grep -q "Host entry" <<<"$1"' _ "$out"
inventory '{"nopy": "nopy"}'
rc=0
out=$(doctor) || rc=$?
check 'a host without python3 fails' test "$rc" = 1
check 'and says so' matches "$out" '✗ python3: missing or not working'
check 'though it is reached' matches "$out" '✓ reachable in '
inventory '{"gone": "gone", "shut": "shut", "odd": "odd"}'
out=$(doctor || true)
check 'a host with no address is named so' matches "$out" '✗ gone +gone +unknown host'
check 'one that refuses the key' matches "$out" '✗ shut +shut +auth denied'
check 'with the way to install it' matches "$out" 'ssh-copy-id'
check 'and another failure in the words of ssh' matches "$out" 'strange words'
check 'without its escapes' bash -c '! grep -q "owned" <<<"$1"' _ "$out"
rm -f "$HOME/.ssh/config"
inventory '{"inst": "inst"}'
rc=0
out=$(doctor) || rc=$?
check 'no ssh config is a warning' matches "$out" '⚠ ssh config'
check 'and no failure' test "$rc" = 0
command mv "$work/ssh-config" "$HOME/.ssh/config"
command rm -rf "$HOME/.ssh/config.d"

printf '=== a name falls back to the bundled example ===\n'
# examples/hello prints "hello from <host>"; the copies below print whose they are.
mine() { printf '%s\n' '#!/usr/bin/env bash' "echo \"hello: $2\"" >|"$1/playbash-hello" && chmod +x "$1/playbash-hello"; }
mkdir -p "$HOSTS_DIR/fresh/.local/bin"
mine "$HOSTS_DIR/inst/.local/bin" "the host's own"
inventory '{"inst": "inst", "fresh": "fresh"}'
out=$(on_hosts run fresh hello || true)
check 'neither the host nor this machine has it: the bundled example runs' matches "$out" '^hello from '
check 'pushed, and the run succeeds' bash -c 'grep -q "✓ fresh hello in .*(pushed)" "$1"' _ "$work/stdout"
out=$(on_hosts run inst hello || true)
check 'the host'"'"'s own copy still runs first' matches "$out" "hello: the host's own"
out=$(unset PLAYBASH_LIBS && on_hosts run @self hello || true)
check '@self runs the bundled example too' matches "$out" '^hello from '
out=$(playbash list)
check 'list names it as bundled' has_line "$out" 'hello  (bundled)'
check 'beside this machine'"'"'s own' has_line "$out" 'greet'
check 'completion offers both' bash -c \
  'for n in greet hello sample; do grep -qxF -- "$n" <<<"$1" || exit 1; done' _ "$(playbash __complete-playbooks)"
out=$(playbash doctor || true)
check 'doctor names the bundled ones' matches "$out" '✓ playbooks +1 found, all executable; bundled: clean, daily, hello, sample, weekly$'
mine "$HOME/.local/bin" "this machine's"
out=$(on_hosts run fresh hello || true)
check 'this machine'"'"'s copy wins over the bundled one' matches "$out" "hello: this machine's"
out=$(unset PLAYBASH_LIBS && on_hosts run @self hello || true)
check 'on @self as well' matches "$out" "hello: this machine's"
check 'and list shows it as its own' has_line "$(playbash list)" 'hello'
command rm -f "$HOME/.local/bin/playbash-hello"
on_hosts run fresh nosuch >/dev/null || true
check 'a name found nowhere is a failure' showed 'playbook "nosuch" not found'
check 'and so is .., which names a folder of the package' fails playbash run @self ..
check 'with the same message' said 'playbook ".." not found'
mv "$HOME/.local/bin/playbash-greet" "$work/greet.away"
out=$(playbash doctor || true)
check 'with no playbooks of its own, doctor is fine' matches "$out" '✓ playbooks +none of your own; bundled: clean, daily, hello, sample, weekly$'
mv "$work/greet.away" "$HOME/.local/bin/playbash-greet"

printf '=== a host whose login shell is zsh ===\n'
# A stock Mac's login shell is zsh, which runs every command playbash sends there.
if zsh_bin=$(command -v zsh); then
  mkdir -p "$work/zshbin" "$HOSTS_DIR/zown/.local/bin" "$HOSTS_DIR/zbare/.local/bin" "$work/ztree"
  sed "s|exec sh -c|exec $zsh_bin -c|" "$work/hostbin/ssh" >|"$work/zshbin/ssh"
  chmod +x "$work/zshbin/ssh"
  check 'the fake host runs commands under zsh' grep -qF "exec $zsh_bin -c" "$work/zshbin/ssh"
  on_zsh_hosts() {
    local cmd=$1
    shift
    (export PATH="$work/zshbin:$PATH" && kept time_limit "$HOME/.local/bin/playbash" "$cmd" -N "$@")
  }
  greet "$HOSTS_DIR/zown/.local/bin" 'the host'
  printf '%s\n' '#!/usr/bin/env bash' 'echo "ztree ran from $(basename "$(dirname "$0")")"' >|"$work/ztree/main.sh"
  chmod +x "$work/ztree/main.sh"
  inventory '{"zown": "zown", "zbare": "zbare"}'
  out=$(on_zsh_hosts run zown greet || true)
  check 'zsh runs the host'"'"'s own playbook' matches "$out" 'greet: the host on zown'
  check 'after staging the helper there' same_as_package zown playbash.sh
  out=$(on_zsh_hosts run zbare greet || true)
  check 'and pushes this machine'"'"'s copy' matches "$out" 'greet: this machine on zbare'
  out=$(on_zsh_hosts push zbare "$work/ztree" || true)
  check 'and a directory playbook' matches "$out" 'ztree ran from ztree'
  out=$(on_zsh_hosts exec zbare -- echo exec-ran || true)
  check 'exec runs under it' matches "$out" 'exec-ran'
  command rm -f "$HOSTS_DIR/zbare/.cache/playbash-staging/playbash-wrap.py"
  out=$(on_zsh_hosts exec zbare -- echo exec-ran || true)
  check 'and stages a lost wrapper again' matches "$out" 'exec-ran'
  check 'leaving no temporary file' bash -c '! find "$1" -name ".*" -type f | grep -q .' _ "$HOSTS_DIR/zbare/.cache/playbash-staging"
  for z in false "$(command -v zstd >/dev/null && echo true || echo false)"; do
    mkdir -p "$HOME/.cache/playbash/capabilities" "$work/z$z"
    printf '{"zstd": %s}\n' "$z" >|"$HOME/.cache/playbash/capabilities/zbare.json"
    on_zsh_hosts put zbare "$work/src" "~/a tree" || true
    on_zsh_hosts get zbare "~/a tree" "$work/z$z/tree" || true
    check "a folder goes there and back, zstd $z" cmp -s "$work/src/sub/g.txt" "$work/z$z/tree/sub/g.txt"
    on_zsh_hosts put zbare "$work/src/f.txt" "~/it's one" || true
    on_zsh_hosts get zbare "~/it's one" "$work/z$z/f" || true
    check 'and a file' cmp -s "$work/src/f.txt" "$work/z$z/f"
    check 'with its mode' test "$(mode_of "$work/z$z/f")" = -rw-r-----
    check 'and one that is not there fails' fails on_zsh_hosts get zbare "~/none" "$work/z$z/none"
  done
else
  printf '  skip zsh is not installed\n'
fi

printf '=== a path on @self ===\n'
inventory '{"inst": "inst"}'
pushed="$work/pushed"
mkdir -p "$pushed/tree" "$pushed/inst"
printf '%s\n' '#!/usr/bin/env bash' 'echo "hello ran on $PLAYBASH_HOST"' >|"$pushed/hello.sh"
chmod +x "$pushed/hello.sh"
printf '%s\n' '#!/usr/bin/env bash' 'echo "plain ran on $PLAYBASH_HOST"' >|"$pushed/plain.sh"
printf '%s\n' '#!/usr/bin/env bash' 'source "$(dirname "$0")/lib.sh"' 'echo "tree ran with $word"' >|"$pushed/tree/main.sh"
chmod +x "$pushed/tree/main.sh"
printf '%s\n' 'word=its-sibling' >|"$pushed/tree/lib.sh"
cp "$pushed/hello.sh" "$pushed/inst/t.sh"
out=$(on_hosts push @self "$pushed/hello.sh" || true)
check 'push to @self runs the script here' matches "$out" "hello ran on $self_name"
out=$(on_hosts push @self "$pushed/plain.sh" || true)
check 'one without the exec bit runs by its #! line' matches "$out" "plain ran on $self_name"
out=$(on_hosts push @self "$pushed/tree" || true)
check 'a directory runs its main.sh, which finds its siblings' matches "$out" 'tree ran with its-sibling'
out=$(on_hosts run @self "$pushed/hello.sh" || true)
check 'run with a path on @self does the same' matches "$out" "hello ran on $self_name"
on_hosts push inst,@self "$pushed/hello.sh" >/dev/null || true
check 'in a fan-out @self runs it too' showed "✓ $self_name hello.sh in"
check 'beside the other host' showed '✓ inst hello.sh in'
on_hosts push inst,@self "$pushed/{host}/t.sh" >/dev/null || true
check 'a template with no file for @self skips it' showed '1 ok, 1 skipped'

printf '=== Ctrl-C ===\n'
# A terminal's Ctrl-C reaches a process group whose SIGINT is at its default; a background
# job of this script would start with SIGINT ignored, which bash cannot trap. So each run
# gets its own group with SIGINT restored, and a press is a SIGINT to that group. The
# wrapper starts the same way, as sshd starts it: an ignored SIGINT would reach its playbook.
own_group='import os, signal, sys; os.setpgid(0, 0); signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])'
wait_step() {
  local i
  for ((i = 0; i < 100; ++i)); do
    grep -qxF -- "$1" "$work/steps.log" 2>/dev/null && return 0
    sleep 0.1
  done
  return 1
}
printf '%s\n' '#!/usr/bin/env bash' 'set -euCo pipefail' \
  'source "$PLAYBASH_LIBS/playbash.sh"' \
  'step() { if [ -n "${HANDLES:-}" ]; then trap "exit 3" INT; fi; echo "$1" >>"$STEPS"; sleep "$2"; }' \
  'playbash_section one step one 30' \
  'playbash_section two step two "${SLOW_TWO:-0}"' \
  'playbash_section three step three 0' \
  'playbash_section_report' >|"$work/pb/playbash-ctrlc"
chmod +x "$work/pb/playbash-ctrlc"
# Runs the playbook in its own group, presses Ctrl-C once per step named, each time that
# step has started, and prints the playbook's exit code.
press_at() {
  command rm -f "$work/steps.log" "$work/report.jsonl"
  PLAYBASH_LIBS="$libs" STEPS="$work/steps.log" \
    PLAYBASH_REPORT="$work/report.jsonl" python3 -c "$own_group" "$work/pb/playbash-ctrlc" >/dev/null 2>&1 &
  local pid=$! step rc=0
  for step; do wait_step "$step" && kill -INT -- "-$pid"; done
  wait "$pid" || rc=$?
  echo "$rc"
}
check 'by hand, one press ends the playbook' test "$(press_at one)" = 130
check 'before the next section' test "$(steps)" = one
check 'also when the command handles it' test "$(HANDLES=1 press_at one) $(steps)" = '130 one'
check 'under the runner, one press fails only the running section' \
  test "$(PLAYBASH_HOST=h press_at one)" = 1
check 'and the rest of the playbook runs' test "$(steps)" = one,two,three
check 'the section is reported as interrupted' event '"msg":"interrupted","kind":"section","target":"one"'
check 'and counts as a failure' event 'section failures: one'
check 'each press interrupts one section' \
  test "$(PLAYBASH_HOST=h SLOW_TWO=30 press_at one two)" = 1
check 'and the playbook goes on' test "$(steps)" = one,two,three
check 'both are counted' event 'section failures: one, two'

wrapper="$libs/playbash-wrap.py"
check 'the wrapper announces its pid' \
  matches "$(python3 -u "$wrapper" true 2>&1 | head -1)" '^__playbash_wrap_pid [0-9]+$'
repo="$work/repo"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q "$repo"
git -C "$repo" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m 'the first commit'
git -C "$repo" config core.pager 'read -r _ </dev/tty; cat'
check 'a command that would page returns through the wrapper' \
  matches "$(time_limit python3 -u "$wrapper" git -C "$repo" log --oneline -1 </dev/null 2>&1)" 'the first commit'
check 'every program run there is told not to page' \
  matches "$(PAGER=less GIT_PAGER=less python3 -u "$wrapper" sh -c 'echo "[$PAGER $GIT_PAGER]"' </dev/null 2>&1)" '\[cat cat\]'
unset GIT_CONFIG_GLOBAL GIT_CONFIG_NOSYSTEM
command rm -f "$work/steps.log" "$work/report.jsonl"
PLAYBASH_LIBS="$libs" STEPS="$work/steps.log" PLAYBASH_HOST=h \
  PLAYBASH_REPORT="$work/report.jsonl" \
  python3 -c "$own_group" python3 -u "$wrapper" "$work/pb/playbash-ctrlc" >|"$work/wrap.out" 2>&1 &
wrap_pid=$!
rc=0
wait_step one && kill -USR1 "$wrap_pid"
wait "$wrap_pid" || rc=$?
check 'SIGUSR1 to the wrapper interrupts the running section' test "$rc" = 1
check 'the playbook reports it' event '"msg":"interrupted","kind":"section","target":"one"'
check 'and goes on' test "$(steps)" = one,two,three
check 'the pid line came first' test "$(head -1 "$work/wrap.out")" = "__playbash_wrap_pid $wrap_pid"

focus() {
  node --input-type=module -e "
    import {HostSlot, StatusBoard} from '$src/render.js';
    let now = 1000;
    Date.now = () => now;
    const board = new StatusBoard(['a', 'b'].map(n => new HostSlot(n, 5)), {playbook: 'p', rectHeight: 5});
    board.hostStarted('a');
    board.hostStarted('b');
    now = 2000;
    board.hostChunk('b', 'x\n');
    $1
  " 2>|"$work/stderr"
}
check 'focus moves to a host that prints while the focused one is quiet' \
  test "$(focus 'console.log(board.focusName)')" = b
check 'a press targets the host on screen a second before it' \
  test "$(focus 'console.log(board.focusAt(1500), board.focusAt(2500))')" = 'a b'
check 'a pinned host keeps the screen while another prints' \
  test "$(focus "board.pinFocus('a', 3000); now = 2700; board.hostChunk('b', 'y\n'); console.log(board.focusName)")" = a
check 'until the pin runs out' \
  test "$(focus "board.pinFocus('a', 3000); now = 5100; board.hostChunk('b', 'y\n'); console.log(board.focusName)")" = b
check 'the board says how long a host has been quiet' \
  test "$(focus "now = 47000; console.log(board.slotRow(board.byName.get('b')))")" = '· b running 46s · quiet 45s'
check 'once it is worth saying' \
  test "$(focus "now = 12000; console.log(board.slotRow(board.byName.get('b')))")" = '· b running 11s'
rectangle() {
  node --input-type=module -e "
    import {showOn} from '$src/output.js';
    import {Rectangle} from '$src/render.js';
    let now = 1000, drawn = '';
    Date.now = () => now;
    showOn({isTTY: true, columns: 40, write: text => (drawn = text, true)});
    const rect = new Rectangle(2);
    rect.start();
    rect.feed('working\nContinue? ');
    now = 61000;
    rect.redraw();
    console.log(drawn.replace(/\x1b\[[0-9;?]*[A-Za-z]|\r/g, '').trimEnd());
    rect.finish();
  " 2>|"$work/stderr"
}
check 'so does the view of one host, beside an unfinished line' \
  test "$(rectangle)" = $'working\nContinue? · quiet 60s'

# A terminal that wraps every row too long for it, whatever it is told, and keeps what scrolls off.
cat >"$work/terminal.mjs" <<'EOF'
export class Terminal {
  isTTY = true;
  rang = false;
  raw = '';
  lines = [[]];
  x = 0;
  y = 0;
  constructor(columns, rows) {
    this.columns = columns;
    this.rows = rows;
  }
  down() {
    this.lines[++this.y] ??= [];
  }
  write(text) {
    this.raw += text;
    for (const [piece, count, end] of text.matchAll(/\x1b\[([0-9;?]*)([A-Za-z])|[^]/gu)) {
      if (end === 'A') this.y = Math.max(0, this.lines.length - this.rows, this.y - count);
      else if (end === 'K') this.lines[this.y] = [];
      else if (end) continue;
      else if (piece === '\r') this.x = 0;
      else if (piece === '\b') this.x = Math.max(0, this.x - 1);
      else if (piece === '\t') this.x = Math.min(this.columns - 1, this.x + 8 - (this.x % 8));
      else if (piece === '\x07') this.rang = true;
      else if (piece === '\n' || piece === '\f') this.down();
      else this.put(piece, /[漢🍺]/u.test(piece) ? 2 : 1);
    }
    return true;
  }
  put(char, width) {
    if (this.x + width > this.columns) {
      this.x = 0;
      this.down();
    }
    this.lines[this.y][this.x] = char;
    if (width === 2) this.lines[this.y][this.x + 1] = '';
    this.x += width;
  }
  text() {
    return this.lines
      .map(line => Array.from(line, char => char ?? ' ').join('').trimEnd())
      .join('\n')
      .trimEnd();
  }
}
EOF
# What a terminal of $1 columns and $2 rows holds after $3 has drawn on it.
on_terminal() {
  node --input-type=module -e "
    import {showOn} from '$src/output.js';
    import {HostSlot, Rectangle, StatusBoard} from '$src/render.js';
    import {Terminal} from '$work/terminal.mjs';
    Date.now = () => 1000;
    const terminal = new Terminal($1, $2);
    showOn(terminal);
    const boardOf = (names, rectHeight) => {
      const board = new StatusBoard(names.map(n => new HostSlot(n, rectHeight)), {playbook: 'p', rectHeight});
      board.start();
      for (const name of names) board.hostStarted(name);
      return board;
    };
    const manyHosts = Array.from({length: 12}, (_, i) => 'h' + (i + 1));
    $3
  " 2>|"$work/stderr"
}
# Assigned first: bash 3.2 expands braces inside "$(…)".
drawn=$(on_terminal 40 24 "const board = boardOf(['c', 'a', 'd', 'b'], 0);
  board.hostFinished('b', {ok: true, elapsedMs: 1000});
  board.hostFinished('a', {ok: false, statusWord: 'exit 1', elapsedMs: 2000});
  console.log(terminal.text());
  board.finish();")
check 'the board lists the hosts as typed, the finished ones first' \
  test "$drawn" = $'running p on 4 hosts\n\n✗ a exit 1 in 2.0s\n✓ b in 1.0s\n▶ c running 0s\n· d running 0s'
drawn=$(on_terminal 40 10 "const board = boardOf(manyHosts, 5);
  board.hostFinished('h2', {ok: true, elapsedMs: 1000});
  board.hostFinished('h3', {ok: false, statusWord: 'exit 1', elapsedMs: 2000});
  board.hostChunk('h1', 'one\\ntwo\\n');
  console.log(terminal.text());
  board.finish();")
check 'on a short terminal it is drawn once, with the hosts to watch and a count of the rest' \
  test "$drawn" = $'running p on 12 hosts\n\n▶ h1  running 0s\n· h4  running 0s\n· h5  running 0s\n· h6  running 0s\n… 8 more: 6 running, 1 failed, 1 ok\n────────────────────────────────────────\n  two'
drawn=$(on_terminal 40 10 "const board = boardOf(manyHosts, 5);
  board.pinFocus('h12', 3000);
  console.log(terminal.text());
  board.finish();")
check 'the focused host among them' matches "$drawn" '▶ h12 running 0s'
drawn=$(on_terminal 40 5 "const board = boardOf(manyHosts, 5);
  console.log(terminal.text());
  board.finish();")
check 'on a terminal of five rows, too' \
  test "$drawn" = $'running p on 12 hosts\n\n▶ h1  running 0s\n… 11 more: 11 running'
drawn=$(on_terminal 40 24 "const board = boardOf(manyHosts, 5);
  terminal.rows = 10;
  for (let i = 0; i < 5; ++i) board.draw();
  console.log(terminal.text());
  board.finish();")
check 'a terminal that becomes shorter keeps what scrolled off, once' \
  test "$(grep -c 'running p' <<<"$drawn")" = 2
drawn=$(on_terminal 40 10 "const board = boardOf(manyHosts, 5);
  board.finish();
  console.log('left: ' + terminal.text());")
check 'and it leaves nothing behind' test "$drawn" = 'left: '
drawn=$(on_terminal 40 24 "const board = boardOf(['a', 'b'], 4);
  board.hostChunk('a', '\\tone\\ttwo\\tthree\\tfour\\tfive\\n' + '漢'.repeat(30) + '\\n🍺 ' + 'x'.repeat(50) + '\\n');
  board.hostFinished('b', {ok: false, statusWord: 'y'.repeat(60), elapsedMs: 1000});
  console.log(terminal.text());
  board.finish();")
check 'a row with tabs, wide characters, or a long status stays one row' \
  test "$drawn" = "$(printf '%s\n' 'running p on 2 hosts' '' '✗ b yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy' '▶ a running 0s' \
    '────────────────────────────────────────' '        one     two     three   four' \
    '  漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢' '  🍺 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')"
drawn=$(on_terminal 40 24 "const rect = new Rectangle(3);
  rect.start();
  rect.feed('do\\fne\\x07\\n' + '1/32\\b\\b\\b\\b'.repeat(20) + '2/32');
  console.log(terminal.text() + (terminal.rang ? ' rang' : ''));
  rect.finish();")
check 'a bell or a form feed in it does nothing, and a backspace goes back' \
  test "$drawn" = $'done\n\n2/32'
drawn=$(on_terminal 40 24 "const rect = new Rectangle(2);
  rect.start();
  rect.feed('\\x1b[31mred\\n');
  console.log(String(terminal.raw.includes('\\x1b[31mred\\x1b[0m\\n')));
  rect.finish();")
check 'a color that a host leaves on ends with its row' test "$drawn" = true
drawn=$(on_terminal 40 5 "const rect = new Rectangle(20);
  rect.start();
  for (let i = 1; i < 10; ++i) rect.feed(i + '\\n');
  console.log(terminal.text());
  rect.finish();")
check 'the view of one host fits a short terminal' test "$drawn" = $'7\n8\n9'
drawn=$(on_terminal 40 24 "const rect = new Rectangle(1);
  rect.start();
  rect.feed('one\\ntwo\\n');
  console.log(terminal.text());
  rect.finish();")
check 'one line of it shows the last one printed' test "$drawn" = two
drawn=$(on_terminal 40 24 "const rect = new Rectangle(1);
  rect.start();
  rect.feed('one\\ntwo\\n\\n');
  console.log(terminal.text());
  rect.finish();")
check 'and not a blank one after it' test "$drawn" = two
drawn=$(on_terminal 40 24 "const rect = new Rectangle(6);
  rect.start();
  rect.feed('one\\n\\n\\x1b[0m\\n  \\n\\ntwo\\n\\nthree');
  console.log(terminal.text());
  rect.finish();")
check 'blank lines in a row show as one' test "$drawn" = $'one\n\ntwo\n\n\nthree'

inventory '{"all": ["a"]}'
cp "$work/pb/playbash-ctrlc" "$HOME/.local/bin/playbash-ctrlc"
command rm -f "$work/steps.log"
STEPS="$work/steps.log" \
  python3 -c "$own_group" "$HOME/.local/bin/playbash" run @self ctrlc >/dev/null 2>|"$work/stderr" &
runner_pid=$!
rc=0
wait_step one && kill -INT -- "-$runner_pid"
wait "$runner_pid" || rc=$?
check 'without a terminal one press cancels the run' test "$rc" = 130
check 'and says so' said 'SIGINT received, terminating 1 local child(ren)'
check 'no later section ran' test "$(steps)" = one

printf '=== put and get on a host, with zstd there and without ===\n'
inventory '{"inst": "inst", "bare": "bare", "pair": ["inst", "bare"], "a": "a"}'
caps="$HOME/.cache/playbash/capabilities"
xfer="$work/xfer"
mkdir -p "$caps" "$xfer/dir/sub" "$xfer/mute"
printf 'one\n' >"$xfer/f"
printf 'two\n' >"$xfer/dir/sub/g"
head -c 3000000 /dev/urandom >"$xfer/big"
chmod 600 "$xfer/f"
long=$(printf 'x%.0s' {1..200})
# not empty: a Mac's tar never opens an empty file
for i in {1..700}; do echo x >"$xfer/mute/$i$long"; done
chmod 000 "$xfer/mute"/*
kinds=raw
if command -v zstd >/dev/null; then kinds='raw zstd'; else printf '  skip no zstd here\n'; fi
for kind in $kinds; do
  for h in inst bare; do
    printf '{"zstd": %s}\n' "$([[ $kind == zstd ]] && echo true || echo false)" >|"$caps/$h.json"
  done
  to="$xfer/$kind"
  mkdir -p "$to/folder"
  check "$kind: put writes the file" on_hosts put inst "$xfer/f" "$to/f"
  check 'with its content' cmp -s "$xfer/f" "$to/f"
  check 'and its mode' test "$(mode_of "$to/f")" = -rw-------
  on_hosts get inst "$xfer/f" "$to/got" || true
  check 'get reads it' cmp -s "$xfer/f" "$to/got"
  check 'with its mode' test "$(mode_of "$to/got")" = -rw-------
  printf 'mine\n' >"$to/kept"
  check 'get of a file the host lacks fails' fails on_hosts get inst "$xfer/none" "$to/kept"
  check 'says why' showed 'No such file'
  check 'and leaves the local file alone' test "$(<"$to/kept")" = mine
  printf 'x\n' >"$to/suid"
  chmod 4755 "$to/suid"
  on_hosts get inst "$to/suid" "$to/suid-got" || true
  check 'a setuid bit stays on the host' test "$(mode_of "$to/suid-got")" = -rwxr-xr-x
  check 'get onto a folder fails' fails on_hosts get inst "$xfer/f" "$to/folder"
  check 'put onto a folder fails' fails on_hosts put inst "$xfer/f" "$to/folder"
  check 'and leaves nothing in it' test -z "$(command ls -A "$to/folder")"
  on_hosts put inst <(printf 'made\n') "$to/made" || true
  check 'put reads a pipe' test "$(cat "$to/made" 2>/dev/null)" = made
  on_hosts put pair <(printf 'made\n') "$to/made-{host}" || true
  check 'once for every host' test "$(cat "$to"/made-* 2>/dev/null)" = $'made\nmade'
  check 'put of a file the host refuses fails' fails on_hosts put inst "$xfer/big" /dev/null/no/big
  check 'with a reason, not a crash' not_said 'Unhandled'
  check 'a folder goes there' on_hosts put inst "$xfer/dir" "$to/dir"
  check 'whole' cmp -s "$xfer/dir/sub/g" "$to/dir/sub/g"
  check 'and comes back' on_hosts get inst "$xfer/dir" "$to/dir-got"
  check 'the same' cmp -s "$xfer/dir/sub/g" "$to/dir-got/sub/g"
  if [[ $(id -u) -ne 0 ]]; then
    rc=0
    on_hosts put inst "$xfer/mute" "$to/mute" || rc=$?
    check 'put of a folder tar cannot read ends with a failure' test "$rc" = 1
    check 'in its words' showed 'Permission denied'
    check 'and so does get' fails on_hosts get inst "$xfer/mute" "$to/mute-got"
    check 'in them too' showed 'Permission denied'
  fi
  check 'no temporary file is left' test -z "$(find "$xfer" -name '.playbash-*')"
done
mkdir -p "$work/cutbin"
sed 's|HOME=.*|head -c 1000 \| &|; s|exec sh|sh|' "$work/hostbin/ssh" >|"$work/cutbin/ssh"
chmod +x "$work/cutbin/ssh"
printf '{"zstd": false}\n' >|"$caps/inst.json"
printf 'mine\n' >"$xfer/kept"
cut_put() { PATH="$work/cutbin:$PATH" time_limit "$HOME/.local/bin/playbash" put -N inst "$xfer/big" "$xfer/kept" 2>|"$work/stderr"; }
check 'put of a file cut short on the way fails' fails cut_put
check 'and leaves the file that was there' test "$(<"$xfer/kept")" = mine
mkdir -p "$work/padbin"
sed 's|exec sh -c "$1"|sh -c "$1"; case $1 in *"tar cf"*) head -c 3000000 /dev/zero ;; esac|' "$work/hostbin/ssh" >|"$work/padbin/ssh"
chmod +x "$work/padbin/ssh"
(export PATH="$work/padbin:$PATH" && kept "$HOME/.local/bin/playbash" get -N inst "$xfer/dir" "$xfer/padded") >/dev/null || true
check 'a tar stream with more after its end mark is a whole folder' showed '✓ inst get'
command rm -f "$caps/a.json"
playbash put -N a "$xfer/f" "$xfer/never" >/dev/null || true
mkdir -p "$work/rudebin"
printf '%s\n' '#!/bin/sh' 'printf "\033]0;owned\007\033[31mno entry\033[0m\n" >&2' 'exit 1' >|"$work/rudebin/ssh"
chmod +x "$work/rudebin/ssh"
(export PATH="$work/rudebin:$PATH" && kept "$HOME/.local/bin/playbash" get -N inst /x "$xfer/y") >/dev/null || true
check "a host's error is shown without its escapes" bash -c \
  'grep -q "no entry" "$1" && ! grep -q "$(printf "\033")" "$1"' _ "$work/stdout"
check 'a host that cannot be asked is not recorded as having no zstd' bash -c '! [[ -e $1 ]]' _ "$caps/a.json"
chmod -R u+rwX "$xfer"

printf '=== what a run prints, and where ===\n'
inventory '{"inst": "inst", "bare": "bare", "pair": ["inst", "bare"]}'
esc=$'\033'
book() { printf '%s\n' '#!/usr/bin/env bash' "$2" >|"$HOME/.local/bin/playbash-$1" && chmod +x "$HOME/.local/bin/playbash-$1"; }
book loud 'printf "\033[1;36mred?\033[0m\033]0;title\007\033[2 q\033[4@\033[>4;2mplain\n"; printf "10%%\r55%%\rdone\n"; printf "last"'
out=$(on_hosts run inst loud || true)
check 'piped, a run prints whole lines with no escapes' test "$(head -3 <<<"$out")" = $'red?plain\ndone\nlast'
check 'no carriage return' bash -c '! grep -q "$(printf "\r")" "$1"' _ "$work/stdout"
check 'then how it ended' matches "$(sed -n 4p <<<"$out")" '^✓ inst loud in .*\(pushed\)$'
check 'and nothing on stderr' test ! -s "$work/stderr"
book parts 'printf "\303"; sleep 0.3; printf "\251 \033"; sleep 0.3; printf "]0;ti"; sleep 0.3; printf "tle\007 \033[3"; sleep 0.3; printf "1mend\033[0m\n"'
out=$(on_hosts run inst parts || true)
check 'a character or an escape in two chunks is read whole' has_line "$out" 'é  end'
book bulk 'head -c 3000000 /dev/zero | tr "\0" a; echo'
slow_direct() { (export PATH="$work/hostbin:$PATH" && "$HOME/.local/bin/playbash" "$@" 2>/dev/null) | { sleep 1; tr -cd a | wc -c; }; }
check 'a slow reader gets all of it' test "$(slow_direct run -N inst bulk | tr -d ' ')" -ge 3000000
check 'and from this machine' test "$(slow_direct run @self bulk | tr -d ' ')" -ge 3000000
book calm 'trap "exit 0" TERM; sleep 20 & wait'
check 'a run stopped for silence fails, whatever its playbook exits with' \
  fails env PLAYBASH_STDIN_WATCH_TIMEOUT=1 "$HOME/.local/bin/playbash" run @self calm
# The runner's clock and intervals go 60 times faster, so 3 s of silence are 3 minutes to it.
printf '%s\n' 'const t0 = Date.now(), now = Date.now, every = setInterval;' \
  'Date.now = () => t0 + (now() - t0) * 60;' \
  'globalThis.setInterval = (f, ms, ...rest) => every(f, ms / 60, ...rest);' >"$work/fast.mjs"
book mute 'echo start; sleep 3; echo end'
fast() { NODE_OPTIONS="--import file://$work/fast.mjs" kept "$HOME/.local/bin/playbash" run @self mute; }
check 'minutes of silence stop nothing by themselves' has_line "$(fast || true)" 'end'
PLAYBASH_STDIN_WATCH_TIMEOUT=2m kept "$HOME/.local/bin/playbash" run @self mute >/dev/null || true
check 'a limit that is no number is refused' said 'PLAYBASH_STDIN_WATCH_TIMEOUT must be a whole number of seconds'
book bit 'echo it ran'
on_hosts run bare bit >/dev/null || true
chmod -x "$HOSTS_DIR/bare/.cache/playbash-staging/playbash-bit"
check 'a staged playbook that lost its exec bit is staged again' matches "$(on_hosts run bare bit || true)" '^it ran$'
out=$(on_hosts exec pair -- 'printf "a\rb\033[31mc\033[0m\n\nd"' || true)
check 'exec on several hosts prints each one'"'"'s output under its name' \
  matches "$(tr '\n' '|' <<<"$out")" '✓ inst exec in [0-9.]*s\|  bc\|\|  d\|✓ bare exec in [0-9.]*s\|  bc\|\|  d\|'
check 'and nothing on stderr' test ! -s "$work/stderr"
order_of() { (on_hosts exec "$@" -- true || true) | sed -n 's/^✓ \([a-z]*\) .*/\1/p' | paste -sd, -; }
check 'the hosts go in the order typed' test "$(order_of bare,inst)" = bare,inst
check '--asc sorts them from A to Z' test "$(order_of pair --asc)" = bare,inst
check '--desc from Z to A' test "$(order_of bare,inst --desc)" = inst,bare
check 'and the last one given wins' \
  test "$(order_of pair --desc --asc) $(order_of bare,inst --asc --desc)" = 'bare,inst inst,bare'
book news 'source "$PLAYBASH_LIBS/playbash.sh"; playbash_reboot "kernel updated"'
on_hosts run pair news --report >/dev/null || true
check 'with --report, stdout has the report' showed 'reboot - kernel updated'
check 'alone' not_showed '✓'
check 'and stderr the summary' said '✓ inst news in'
# The wrapper gives its command a terminal, and prints its pid first.
terminal() { env -u NO_COLOR -u PLAYBASH_NO_COLOR "${@:2}" python3 -u "$wrapper" sh -c "$1" </dev/null | sed 1d; }
pb="PATH='$work/hostbin':\$PATH '$HOME/.local/bin/playbash'"
check 'on a terminal colors stay' matches "$(terminal "$pb run -N -n 0 inst loud")" "$esc\[1;36mred"
check 'and not with NO_COLOR' bash -c '! grep -q "$2" <<<"$1"' _ "$(terminal "$pb run -N -n 0 inst loud" NO_COLOR=1)" "$esc\["'[0-9;]*m'
terminal "$pb doctor >|'$work/doc.txt'" >/dev/null || true
check 'a file gets none from a terminal' bash -c 'grep -q "playbash doctor" "$1" && ! grep -q "$2" "$1"' _ "$work/doc.txt" "$esc"
out=$(kept "$HOME/.local/bin/playbash" log inst loud || true)
check 'log prints the same lines' test "$(head -3 <<<"$out")" = $'red?plain\ndone\nlast'
orange=$(env -u NO_COLOR -u PLAYBASH_NO_COLOR node --input-type=module -e "
  import {COLOR, showOn} from '$src/output.js';
  showOn({isTTY: true});
  process.stdout.write(COLOR.orange)")
check "by hand, a warning has the summary's color" \
  grep -qF "${orange}WARN" <<<"$(terminal "bash -c \". '$libs/playbash.sh'; playbash_warn careful\"")"
# Six steps, each counted on the host, so a run cut short shows.
six='rm -f ~/steps; for i in 1 2 3 4 5 6; do echo "step $i"; echo "$i" >>~/steps; sleep 0.2; done'
book six "$six; exit 3"
# Runs playbash with a reader that takes one line and quits; its exit status goes to $work/status.
quitting() {
  (
    export PATH="$work/hostbin:$PATH" rc=0
    time_limit "$HOME/.local/bin/playbash" "$@" 2>|"$work/stderr" || rc=$?
    echo "$rc" >|"$work/status"
  ) | head -1 >/dev/null
}
went_on() { test "$(cat "$work/status") $(cat "$1/steps" | tr -d '\n')" = "$2 123456"; }
quitting run -N inst six
check 'a run goes on when its reader quits, and exits as it would' went_on "$HOSTS_DIR/inst" 3
check 'and says nothing of it' test ! -s "$work/stderr"
check 'its log has the rest' has_line "$(playbash log inst six || true)" 'step 6'
quitting run @self six
check 'on this machine too' went_on "$HOME" 3
quitting exec -N inst -- "$six"
check 'a command goes on as well' went_on "$HOSTS_DIR/inst" 0
quitting run -N pair six
check 'and a run on several hosts' went_on "$HOSTS_DIR/bare" 1
out=$(terminal "$pb run -N inst six | head -1")
check 'on a terminal, one line says that the run goes on' \
  test "$(grep -c 'playbash: the reader quit; the run goes on, and Ctrl-C cancels it' <<<"$out")" = 1
check 'and nothing more' test "$(wc -l <<<"$out" | tr -d ' ')" = 2
quitting put -N inst "$work/hostbin/ssh" '~/after-quit'
check 'a transfer ends well' test "$(cat "$work/status")" = 0
(
  export PATH="$work/hostbin:$PATH"
  { time_limit "$HOME/.local/bin/playbash" run -N inst six --report 2>&1 >/dev/null || true; } | head -1 >/dev/null
)
check 'with --report, the reader of stderr may quit' test "$(tr -d '\n' <"$HOSTS_DIR/inst/steps")" = 123456
book late 'head -c 3000000 /dev/zero | tr "\0" a; echo; echo end; echo end >~/late'
(export PATH="$work/hostbin:$PATH" && time_limit "$HOME/.local/bin/playbash" run -N inst late 2>|"$work/stderr" || true) | sleep 1
check 'a host that waited for a slow reader goes on when it quits' test -s "$HOSTS_DIR/inst/late"
book pair2 'echo one; sleep 1; echo two; echo two >>"$STEPS"; sleep 30; echo three >>"$STEPS"'
command rm -f "$work/steps.log"
PATH="$work/hostbin:$PATH" STEPS="$work/steps.log" \
  python3 -c "$own_group" "$HOME/.local/bin/playbash" run -N inst pair2 >| >(head -1 >/dev/null) 2>|"$work/stderr" &
runner_pid=$!
rc=0
wait_step two && sleep 0.5 && kill -INT -- "-$runner_pid" || true
wait "$runner_pid" || rc=$?
check 'Ctrl-C still cancels it' test "$rc $(steps)" = '130 two'
check 'as Ctrl-C' said 'SIGINT received'
command rm -f "$HOME"/.local/bin/playbash-{loud,parts,bulk,calm,mute,bit,news,six,late,pair2}

printf '=== events keep their text ===\n'
book tinted 'source "$PLAYBASH_LIBS/playbash.sh"
playbash_warn "$(printf "disk \033[31mfull\033[0m, \a\001\177 100%% \\\\ \"quoted\"")" --target /var
playbash_error "backup failed" --target /srv/data'
out=$(on_hosts run inst tinted || true)
check 'a warning with a color in it arrives, without the color' has_line "$out" '  ⚠ /var · disk full,  100% \ "quoted"'
check 'an error names what it is about' has_line "$out" '  ✖ /srv/data · backup failed'
check 'and nothing is called malformed' test ! -s "$work/stderr"
on_hosts run inst tinted --report >/dev/null || true
check 'nor is the report without it' showed 'error [/srv/data] - backup failed'
book differ 'source "$PLAYBASH_LIBS/playbash.sh"
case $PLAYBASH_HOST in inst) playbash_warn "disk 91% full" ;; *) playbash_warn "certificate expires" ;; esac
playbash_warn "clock is off" --target ntp
playbash_reboot "kernel $PLAYBASH_HOST updated"'
out=$(on_hosts run pair differ || true)
check 'the same warning on two hosts is one line, with its text' has_line "$out" '⚠ ntp · clock is off · 2 hosts: inst, bare'
check 'different ones are not' test "$(grep -c '· 2 hosts' <<<"$out")" = 2
check 'one kind of action is, whatever its reason' has_line "$out" '⏵ reboot · 2 hosts: inst, bare'
on_hosts run pair differ --report >/dev/null || true
check 'the report says it too' showed 'ntp - clock is off - 2 hosts: inst, bare'
book odd 'printf "%s\n" "{\"level\":\"constructor\",\"msg\":\"x\"}" null 7 "{\"level\":\"warn\",\"msg\":\"a\\u001b]0;owned\\u0007b\"}" "{\"level\":\"warn\"}" "not \033json" >>"$PLAYBASH_REPORT"'
out=$(on_hosts run inst odd || true)
check 'an event from a host cannot drive the terminal' has_line "$out" '  ⚠ ab'
check 'or stop the summary' matches "$(sed -n 1p <<<"$out")" '^✓ inst odd in'
check 'and what is no event is named as such' test "$(grep -c 'ignoring malformed' "$work/stderr")" = 5
check 'without its escapes' bash -c '! grep -q "$(printf "\033")" "$1"' _ "$work/stderr"
check 'under bash 3.2 too, where a Mac has it' bash -c \
  'env -u PLAYBASH_REPORT true; r=$1/r32; PLAYBASH_LIBS=$2 PLAYBASH_REPORT=$r /bin/bash -c "source \"\$PLAYBASH_LIBS/playbash.sh\"; playbash_warn \"\$(printf \"a\\033[1mb\\tc\")\"" && grep -qF "a\\u001b[1mb\\tc" "$r"' _ "$work" "$libs"
command rm -f "$HOME"/.local/bin/playbash-{tinted,differ,odd}

printf '=== a section inside a section ===\n'
# `inner` is a script of its own with sections, as a maintenance command that a playbook runs.
printf '%s\n' '#!/usr/bin/env bash' 'source "$PLAYBASH_LIBS/playbash.sh"' \
  'playbash_section web sh -c "echo pulling web; echo no route to web; exit 1"' \
  'playbash_section db true' \
  'playbash_section mail sh -c "echo pulling mail; exit 7"' \
  '[ -z "${CRASH-}" ] || exit 5' \
  'playbash_section_report' >|"$work/inner"
chmod +x "$work/inner"
book nested "source \"\$PLAYBASH_LIBS/playbash.sh\"
playbash_section docker '$work/inner'
playbash_section apt sh -c 'echo E: no such host; exit 100'
playbash_section last echo all is well
playbash_section_report"
nested=$'  ⚠ docker/web · failed (exit 1)\n  ⚠ docker/mail · failed (exit 7)\n  ⚠ apt · failed (exit 100)'
out=$(on_hosts run inst nested || true)
check 'a failed section shows its full name, once' test "$(grep -E '^  [⚠✖]' <<<"$out")" = "$nested"
check 'its heading has the full name too' has_line "$out" 'docker/web'
check 'one that stands alone keeps its own' has_line "$out" 'last'
check 'an outer section that stopped on its own is listed too' \
  has_line "$(CRASH=1 on_hosts run inst nested || true)" '  ⚠ docker · failed (exit 5)'
out=$(on_hosts run inst nested --report || true)
check 'the report lists each failed section once' \
  test "$(grep -E '^  [a-z]+ ' <<<"$out")" = $'  section [docker/web] - failed (exit 1)\n  section [docker/mail] - failed (exit 7)\n  section [apt] - failed (exit 100)'
book kinds 'source "$PLAYBASH_LIBS/playbash.sh"; playbash_action summary "read the summary"; playbash_action section "fix it"'
out=$(on_hosts run inst kinds || true)
check 'an action of any kind stays' test "$(grep -c '⏵' <<<"$out")" = 2
command rm -f "$HOME/.local/bin/playbash-kinds"
out=$(PLAYBASH_LIBS="$libs" "$work/inner" 2>&1 || true)
check 'run by hand, a script lists its own names' \
  has_line "$out" 'ERROR  summary section failures: web, mail'

printf '=== the last lines of a failed section ===\n'
# under NAME: the … lines that follow the failure of section $2 in the output $1
under() { awk -v head="  ⚠ $2 · " 'index($0, head) == 1 { on = 1; next } !/^    … / { on = 0 } on' <<<"$1"; }
out=$(on_hosts run inst nested || true)
check 'each failed section shows its own last two' test "$(under "$out" docker/web)" = $'    … pulling web\n    … no route to web'
check 'never a line from before it' test "$(under "$out" docker/mail)" = '    … pulling mail'
check 'in place of the last lines of the run' bash -c '! grep -q "all is well$" <<<"$(grep … <<<"$1")"' _ "$out"
long=$(printf 'x%.0s' {1..300})
book lines "source \"\$PLAYBASH_LIBS/playbash.sh\"
playbash_section same sh -c 'echo before; echo no space left; echo; echo no space left; exit 1'
playbash_section silent false
playbash_section long sh -c 'echo $long; printf \"\\033[31mred\\033[0m, no newline\"; exit 1'
playbash_section file sh -c 'echo into a file; exit 1' >\"\$HOME/section.out\"
echo outside every section
playbash_section_report"
out=$(on_hosts run inst lines || true)
check 'a line said twice shows once' test "$(under "$out" same)" = '    … no space left'
check 'a section that printed nothing shows nothing' test -z "$(under "$out" silent)"
check 'a long line is whole, and the last needs no newline' test "$(under "$out" long)" = "    … $long"$'\n    … red, no newline'
check 'a section redirected to a file leaves only text there' \
  test "$(<"$HOSTS_DIR/inst/section.out")" = $'\nfile\ninto a file'
check 'the marks reach neither the screen' bash -c '! grep -q 7273 "$1"' _ "$work/stdout"
check 'nor the log as shown' bash -c '! grep -q 7273 <<<"$1"' _ "$(playbash log inst lines)"
out=$(on_hosts run pair lines || true)
check 'several hosts show them too' test "$(grep -c '^    … no space left$' <<<"$out")" = 2
book slowmark 'source "$PLAYBASH_LIBS/playbash.sh"
printf "\033]72"; sleep 0.3; printf "73;start\007"; echo the reason; printf "\033]7273;failed;split"; sleep 0.3; printf "\007"
playbash_warn "failed (exit 1)" --kind section --target split; exit 1'
check 'a mark that arrives in two chunks is read whole' \
  test "$(under "$(on_hosts run inst slowmark || true)" split)" = '    … the reason'
book dies 'source "$PLAYBASH_LIBS/playbash.sh"; echo no disk; exit 4'
check 'a playbook that stops outside a section shows the last lines of the run' \
  has_line "$(on_hosts run inst dies || true)" '  … no disk'
book stops 'source "$PLAYBASH_LIBS/playbash.sh"; playbash_section one sh -c "echo broken; exit 1"; echo no such folder; exit 4'
out=$(on_hosts run inst stops || true)
check 'also after a section that failed' has_line "$out" '  … no such folder'
check 'which keeps its own' test "$(under "$out" one)" = '    … broken'
book asks 'source "$PLAYBASH_LIBS/playbash.sh"; playbash_section one sh -c "echo broken; exit 1"; echo "[sudo] password for me: "; sleep 20'
out=$(on_hosts run inst asks || true)
check 'so does one stopped at a password prompt' has_line "$out" '  … [sudo] password for me:'
check 'beside its failed section' test "$(under "$out" one)" = '    … broken'
command rm -f "$HOME"/.local/bin/playbash-{lines,slowmark,dies,stops,asks}


printf '=== @self runs like any other host ===\n'
book like 'source "$PLAYBASH_LIBS/playbash.sh"
[ -t 0 ] && [ -t 1 ] && echo "on a terminal"
echo "TERM=${TERM-} PAGER=${PAGER-}"
bad() { echo "no disk" >&2; return 1; }
playbash_section one bad
playbash_section_report'
for host in inst @self; do
  out=$(TERM=xterm on_hosts run "$host" like || true)
  check "$host: a playbook has a terminal" has_line "$out" 'on a terminal'
  check "$host: what it writes to stderr shows" has_line "$out" 'no disk'
  check "$host: a failed section shows its last lines" test "$(under "$out" one)" = '    … no disk'
  check "$host: a command has a terminal too" has_line "$(on_hosts exec "$host" -- '[ -t 1 ] && echo "a terminal"' || true)" 'a terminal'
done
# sshd sets no TERM either, and bash then says dumb.
check 'no TERM of this terminal reaches a playbook here' has_line "$out" 'TERM=dumb PAGER=cat'
cp "$pushed/hello.sh" "$pushed/it's two words.sh"
check 'a path with a space and a quote runs here' \
  matches "$(on_hosts push @self "$pushed/it's two words.sh" || true)" "hello ran on $self_name"
book bare 'echo ran'
chmod -x "$HOME/.local/bin/playbash-bare"
check 'a playbook here without its exec bit fails' fails on_hosts run @self bare
check 'and says why' showed 'not executable there'
# Runs a command on a terminal of its own, with this stdin as its keyboard.
# (pty.spawn would do, but Python 3.9's, a stock Mac's, outlives the command.)
printf '%s\n' 'import os, pty, select, signal, sys' \
  'pid, fd = pty.fork()' \
  'if pid == 0: signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' \
  'ends = [0, fd]' \
  'while True:' \
  '    for end in select.select(ends, [], [])[0]:' \
  '        try: data = os.read(end, 4096)' \
  '        except OSError: data = b""' \
  '        if end == fd and not data: sys.exit()' \
  '        if data: os.write(fd if end == 0 else 1, data)' \
  '        else: ends.remove(0)' >"$work/typing.py"
typing() { time_limit python3 "$work/typing.py" "$@"; }
# Types a Ctrl-C at the live view once the first section runs.
press_live() {
  command rm -f "$work/steps.log"
  { wait_step one && sleep 1 && printf '\003'; wait_step three; sleep 1; } |
    STEPS="$work/steps.log" typing sh -c "$pb run -N $1 ctrlc" || true
}
for host in inst @self; do
  out=$(press_live "$host")
  check "$host: one Ctrl-C at the live view ends the running section" matches "$out" 'one .*interrupted'
  check "$host: and the run goes on" test "$(steps)" = one,two,three
done
# A command that ends and leaves the terminal raw, as chezmoi 2.75.0 does.
printf '%s\n' '#!/usr/bin/env bash' 'set -euCo pipefail' \
  'source "$PLAYBASH_LIBS/playbash.sh"' \
  'playbash_section raw stty raw -echo' \
  'playbash_section after sh -c "stty -a >\"$STEPS.tty\""' \
  'playbash_section one sh -c "echo one >>\"$STEPS\"; sleep 5"' \
  'playbash_section two sh -c "echo two >>\"$STEPS\""' \
  'playbash_section_report' >|"$work/pb/leaves-raw"
chmod +x "$work/pb/leaves-raw"
command rm -f "$work/steps.log" "$work/steps.log.tty"
{ wait_step one && sleep 0.5 && printf '\003'; } |
  PLAYBASH_LIBS="$libs" STEPS="$work/steps.log" typing "$work/pb/leaves-raw" >/dev/null || true
modes=$(tr ' ;' '\n\n' <"$work/steps.log.tty" | grep -xE -- '-?(opost|isig|icanon|echo)' | sort | tr '\n' ' ')
check 'a section that leaves the terminal raw changes it for no other' test "$modes" = 'echo icanon isig opost '
check 'and Ctrl-C still ends the playbook' test "$(steps)" = one
# One that a command before the playbook left so, with its echo on.
printf '%s\n' '#!/usr/bin/env bash' 'set -euCo pipefail' \
  'source "$PLAYBASH_LIBS/playbash.sh"' \
  'playbash_section one sh -c "stty -a >\"$STEPS.tty\"; echo one >>\"$STEPS\"; sleep 2"' \
  'playbash_section two sh -c "echo two >>\"$STEPS\""' >|"$work/pb/starts-raw"
chmod +x "$work/pb/starts-raw"
command rm -f "$work/steps.log" "$work/steps.log.tty"
{ wait_step one && sleep 0.5 && printf '\003\003\003'; } |
  PLAYBASH_LIBS="$libs" STEPS="$work/steps.log" typing sh -c 'stty raw; exec "$1"' _ "$work/pb/starts-raw" >/dev/null || true
modes=$(tr ' ;' '\n\n' <"$work/steps.log.tty" | grep -xE -- '-?(opost|isig|icanon|echo)' | sort | tr '\n' ' ')
check 'a playbook started in a raw terminal sets it right' test "$modes" = 'echo icanon isig opost '
check 'so Ctrl-C ends it' test "$(steps)" = one
# The terminal is the foreground's: a background job that sets it is stopped.
printf '%s\n' '#!/usr/bin/env bash' 'set -euCo pipefail' \
  'source "$PLAYBASH_LIBS/playbash.sh"' \
  'playbash_section one sh -c "echo one >>\"$STEPS\"; sleep 2"' \
  'playbash_section two sh -c "echo two >>\"$STEPS\""' >|"$work/pb/behind"
chmod +x "$work/pb/behind"
command rm -f "$work/steps.log"
PLAYBASH_LIBS="$libs" STEPS="$work/steps.log" typing bash -c \
  'set -m; "$1" & sleep 1; stty -echo; wait "$!"; stty -a >|"$STEPS.tty"; kill -KILL -- "-$!" 2>/dev/null' \
  _ "$work/pb/behind" </dev/null >/dev/null || true
check 'a playbook in the background runs on when the terminal changes' test "$(steps)" = one,two
check 'and leaves it as it is' grep -qE -- '-echo( |;|$)' "$work/steps.log.tty"
book stubborn 'trap "" TERM; echo $$ >|"$HOME/stubborn"; echo one >>"$STEPS"; while :; do sleep 0.2; done'
command rm -f "$work/steps.log"
STEPS="$work/steps.log" python3 -c "$own_group" "$HOME/.local/bin/playbash" run @self stubborn >/dev/null 2>|"$work/stderr" &
runner_pid=$!
wait_step one && kill -INT -- "-$runner_pid" || true
wait "$runner_pid" || true
sleep 0.5
gone() { ! kill -KILL "$(cat "$1")" 2>/dev/null; }
check 'a playbook that ignores SIGTERM ends with a cancelled run' gone "$HOME/stubborn"
command rm -f "$HOME"/.local/bin/playbash-{like,bare,stubborn}

printf '=== what a host gives a playbook ===\n'
check 'its terminal has a size' has_line "$(on_hosts exec inst -- 'stty size' || true)" '24 80'
check 'the size of the one here' \
  matches "$(typing sh -c "stty rows 40 cols 111; $pb exec -N -n 0 inst -- 'stty size; echo \$LINES \$COLUMNS'" </dev/null | tr -d '\r' | paste -sd, -)" '40 111,40 111'
if locale -a | grep -ix 'c\.utf-\{0,1\}8' >/dev/null; then
  mkdir -p "$HOSTS_DIR/inst/names"
  touch "$HOSTS_DIR/inst/names/résumé.txt"
  check 'a name outside ASCII shows as it is' \
    has_line "$(on_hosts exec inst -- 'ls ~/names' || true)" 'résumé.txt'
  check 'in English, whatever the host speaks' has_line \
    "$(LC_TIME=C LANGUAGE=de on_hosts exec inst -- 'echo "$LC_ALL,${LANGUAGE-}"; sort <<<"$(printf "b\nA\na")" | paste -sd, -' | head -2 | paste -sd' ' -)" \
    'C.UTF-8, A,a,b'
else
  printf '  skip no C.UTF-8 locale here\n'
fi
# The wrapper announces itself, then its command is silent; the reader takes the announcement.
orphan="$work/orphan"
python3 -u "$wrapper" sh -c "echo \$\$ >'$orphan'; exec sleep 30" </dev/null | { sleep 1; head -1 >/dev/null; } &
sleep 3
check 'a silent playbook ends when its caller is gone' gone "$orphan"
command rm -f "$orphan"
"$HOME/.local/bin/playbash" exec @self -- "echo \$\$ >'$orphan'; exec sleep 30" >/dev/null 2>&1 &
runner_pid=$!
for ((i = 0; i < 50; ++i)); do [[ -s $orphan ]] && break; sleep 0.1; done
{ kill -KILL "$runner_pid" && wait "$runner_pid"; } 2>/dev/null || true
sleep 2
check 'also here, when playbash is killed outright' gone "$orphan"

printf '=== --sudo ===\n'
# Asks as sudo does: echo off first, then the prompt, and three tries. The
# process goes by the name that ran it, so links to bash stand in for programs.
mkdir -p "$work/named"
for name in sudo other; do ln -s "$(command -v bash)" "$work/named/$name"; done
printf '%s\n' 'shown=$(stty -g </dev/tty)' \
  'for _ in 1 2 3; do' \
  '  stty -echo </dev/tty' \
  '  printf "%s" "$ASKS" >/dev/tty' \
  '  IFS= read -r word </dev/tty' \
  '  stty "$shown" </dev/tty' \
  '  echo >/dev/tty' \
  '  echo one >>"$TRIES"' \
  '  [[ $word != pä55 ]] || exec "$@"' \
  '  echo "$REFUSAL"' \
  'done' \
  'echo "sudo: 3 incorrect password attempts" >&2' \
  'exit 1' >"$work/asks"
for name in sudo other; do
  printf '%s\n' '#!/bin/sh' "exec '$work/named/$name' '$work/asks' \"\$@\"" >"$work/ask$name"
  chmod +x "$work/ask$name"
done
export ASKS='[sudo] password for me: '
export TRIES="$work/tries" REFUSAL='Sorry, try again.'
# Runs playbook $1 here as --sudo does with the password $2.
sudo_run() {
  command rm -f "$TRIES"
  time_limit node --input-type=module -e "
    import {runSingle} from '$src/runner.js';
    await runSingle({playbook: '$1', sudoPassword: '$2'}, {name: 'me', isSelf: true}, {});
  " 2>|"$work/stderr"
}
tries() { wc -l <"$TRIES" | tr -d ' '; }
book twice "$work/asksudo echo one; $work/asksudo echo two"
out=$(sudo_run twice pä55 || true)
check 'every prompt is answered' test "$(grep -cx 'one\|two' <<<"$out")" = 2
check 'each once' test "$(tries)" = 2
check 'and the run passes' matches "$out" '^✓ me twice'
for REFUSAL in 'Sorry, try again.' 'sudo: Authentication failed, try again.' 'doas: Authentication failed'; do
  out=$(sudo_run twice wrong || true)
  check "a wrong password stops the host: $REFUSAL" matches "$out" '^✗ me twice wrong password'
  check 'after one try' test "$(tries)" = 1
done
REFUSAL='Nope.'
out=$(sudo_run twice wrong || true)
check 'also after a refusal in words of its own' matches "$out" '^✗ me twice wrong password'
check 'once sudo gives up' test "$(tries)" = 3
book git "$work/asksudo echo one; echo \"fatal: Authentication failed for 'https://example.com/x.git/'\"; sleep 0.3; exit 7"
check 'another program that fails to sign in is no wrong password' matches "$(sudo_run git pä55 || true)" '^✗ me git exit 7'
book prints 'echo "[sudo] password for me: "; printf "Password: "; sleep 1.5; echo; echo done'
out=$(sudo_run prints pä55 || true)
check 'what only looks like a prompt gets no answer' has_line "$out" 'done'
check 'so no password shows' bash -c '! grep -q "pä55" <<<"$1"' _ "$out"
check 'nor is one logged' bash -c '! grep -rq "pä55" "$1"' _ "$HOME/.cache/playbash/runs/me"
# Runs playbook $1 and checks that the password went nowhere.
no_password_for() {
  out=$(sudo_run "$1" pä55 || true)
  check '  no password typed' test ! -e "$TRIES"
  check '  none shown' bash -c '! grep -q "pä55" <<<"$1"' _ "$out"
  check '  none logged' bash -c '! grep -rq "pä55" "$1"' _ "$HOME/.cache/playbash/runs/me/$1"
}
printf '%s\n' 'import pty, sys' 'pty.spawn(sys.argv[1:])' >"$work/inside.py"
book other "ASKS='Password: ' $work/askother echo signed in"
no_password_for other
check 'another program that asks for a password stops the host' matches "$out" '^✗ me other needs password'
check 'and the summary says who asked' matches "$out" 'a program other than sudo or doas asked for a password'
book inner "python3 $work/inside.py $work/asksudo echo signed in"
no_password_for inner
check 'so does sudo in a terminal inside the terminal' matches "$out" '^✗ me inner needs password'
book innertext "python3 $work/inside.py bash -c 'echo Password:; sleep 1.5; echo done'"
no_password_for innertext
check 'plain output there stops nothing' has_line "$out" 'done'
# As sudo does while it runs a command on a terminal of the command's own.
printf '%s\n' 'shown=$(stty -g </dev/tty)' 'stty -echo </dev/tty' "bash -c 'echo Password:; IFS= read -r -t 2 typed </dev/tty; echo \"typed: \$typed\"'" \
  'stty "$shown" </dev/tty' 'echo done' >"$work/runs"
book running "'$work/named/sudo' '$work/runs'"
no_password_for running
check 'nor does the output of what sudo runs' has_line "$out" 'done'
book leaves 'echo "Password:"; exit 5'
# A busy runner hears of the prompt and of the playbook's end in one turn of its event loop.
echo 'setInterval(() => { const t = Date.now(); while (Date.now() - t < 400); }, 1).unref();' >"$work/busy.mjs"
out=$(NODE_OPTIONS="--import file://$work/busy.mjs" sudo_run leaves pä55 || true)
check 'an answer to a playbook that has ended harms nothing' matches "$out" '^✗ me leaves exit 5'
# The keyboard waits for playbash's own prompt, then types $1.
at_prompt() {
  command rm -f "$TRIES" "$work/typed"
  : >"$work/typed"
  {
    for ((i = 0; i < 100; ++i)); do
      grep -q 'Password: ' "$work/typed" && break
      sleep 0.1
    done
    printf "$1"
    sleep 3
  } | typing sh -c "trap : INT; $pb exec @self --sudo -- $work/asksudo echo signed in; echo status \$?; stty -a" >>"$work/typed" || true
  tr -d '\r' <"$work/typed"
}
out=$(at_prompt 'pä55\n')
check 'a typed password with a letter outside ASCII arrives whole' has_line "$out" 'signed in'
check 'and stays hidden' bash -c '! grep -q "pä55" <<<"$1"' _ "$out"
# A busy machine starts a program late, and the Ctrl-C can come first.
printf '%s\n' "import cp from 'node:child_process';" "import {syncBuiltinESMExports} from 'node:module';" \
  'const start = cp.spawnSync;' \
  'cp.spawnSync = (...args) => { const t = Date.now(); while (Date.now() - t < 500); return start(...args); };' \
  'syncBuiltinESMExports();' >"$work/late.mjs"
out=$(NODE_OPTIONS="--import file://$work/late.mjs" at_prompt '\003')
check 'Ctrl-C at the prompt ends playbash' has_line "$out" 'status 130'
check 'with nothing run' test ! -e "$TRIES"
check 'and the terminal shows what is typed again' matches "$out" '(^|[ ;])echo([ ;]|$)'
unset TRIES REFUSAL ASKS
command rm -f "$HOME"/.local/bin/playbash-{twice,git,prints,leaves,other,inner,innertext,running}

printf '=== the way to the log ===\n'
out=$(on_hosts run inst nested || true)
check 'a failed run prints the command that opens its log' has_line "$out" '  ↳ playbash log inst nested'
check 'and the path, which a later run does not change' matches "$out" "^    $HOME/.cache/playbash/runs/inst/nested/[^/]+\.log\$"
check 'the command opens that log' matches "$(playbash log inst nested)" '^E: no such host$'
out=$(on_hosts run pair nested || true)
check 'so does each host of several' has_line "$out" '  ↳ playbash log bare nested'
on_hosts exec pair -- 'exit 3' >/dev/null || true
check 'and a failed exec' showed '  ↳ playbash log inst exec'
command rm -f "$HOME/.local/bin/playbash-nested"

printf '=== package-manager steps ===\n'
# Stub managers and a stub sudo log each command line; PATH holds them and the
# basic tools only, so what the test machine has installed decides nothing.
pkgbin="$work/pkgbin"
pkglog="$work/pkg.log"
mkdir -p "$pkgbin"
for t in bash sh env id uname head grep mktemp rm date cat sed tr dirname basename awk mkdir ps sleep tail; do
  ln -s "$(command -v "$t")" "$pkgbin/$t"
done
stub() { printf '%s\n' '#!/bin/sh' "echo \"$1 \$*\" >>\"$pkglog\"" "${2:-exit 0}" >|"$pkgbin/$1" && chmod +x "$pkgbin/$1"; }
for t in apt apt-get brew flatpak; do stub "$t"; done
for t in sudo doas; do stub "$t" 'exec "$@"'; done
pkg() {
  command rm -f "$pkglog" "$work/pkg.jsonl"
  PATH="$pkgbin" PLAYBASH_LIBS="$libs" PLAYBASH_REPORT="$work/pkg.jsonl" bash -c "${2-}"'
    source "$PLAYBASH_LIBS/playbash.sh"; source "$PLAYBASH_LIBS/playbash-pkg.sh"; '"$1" 2>|"$work/stderr"
}
logged() { command paste -sd '|' "$pkglog" 2>/dev/null; }
check 'the managers here, in run order' test "$(pkg 'playbash_pkg_managers upgrade' | command paste -sd ' ' -)" = 'apt brew flatpak'
check 'and the ones with a clean step' test "$(pkg 'playbash_pkg_managers clean' | command paste -sd ' ' -)" = 'apt brew flatpak'
if [[ $(id -u) -ne 0 ]]; then
  pkg 'playbash_pkg_upgrade apt -y' >/dev/null
  check 'apt runs the command lines the passwordless rules name' \
    test "$(logged)" = 'sudo apt update|apt update|sudo apt upgrade -y|apt upgrade -y'
  pkg 'playbash_pkg_clean apt -y' >/dev/null
  check 'and cleans with them' \
    test "$(logged)" = 'sudo apt autoremove -y|apt autoremove -y|sudo apt autoclean -y|apt autoclean -y'
  out=$(pkg 'playbash_pkg_upgrade apt')
  check 'without -y nothing answers its prompts' test "$(logged)" = 'sudo apt update|apt update|sudo apt upgrade|apt upgrade'
  check 'and each command line is shown before it runs' has_line "$out" 'sudo apt upgrade'
  stub snap
  out=$(pkg 'playbash_pkg_upgrade snap' 'shopt -s expand_aliases; alias sudo=doas')
  check "a caller's alias for sudo applies" test "$(logged)" = 'doas snap refresh|snap refresh'
  check 'and the line shown still says sudo' has_line "$out" 'sudo snap refresh'
  command rm -f "$pkgbin/snap"
fi
pkg 'playbash_pkg_upgrade brew -y' >/dev/null
check 'brew runs as the user' test "$(logged)" = 'brew update|brew upgrade -y'
pkg 'playbash_pkg_clean brew -y' >/dev/null
check 'and cleans as the user' test "$(logged)" = 'brew autoremove|brew cleanup --prune=all --scrub'
stub apt '[ "$1" = update ] && exit 100; exit 0'
check 'a failed refresh fails the step' fails pkg 'playbash_pkg_upgrade apt -y'
check 'before the upgrade runs' bash -c '! grep -q "apt upgrade" "$1"' _ "$pkglog"
stub apt
check 'a manager with no such step is refused' fails pkg 'playbash_pkg_clean snap -y'
check 'by name' said 'snap has no clean step'
check 'and so is a second argument other than -y' fails pkg 'playbash_pkg_upgrade apt --force'
if [[ -e /var/run/reboot-required ]]; then
  printf '  skip this machine waits for a reboot itself\n'
else
  stub needs-restarting 'exit 1'
  pkg 'playbash_pkg_reboot_check'
  check 'needs-restarting -r exiting 1 is a reboot' grep -qF '"msg":"needs-restarting reports a reboot is required"' "$work/pkg.jsonl"
  stub needs-restarting
  pkg 'playbash_pkg_reboot_check'
  check 'exiting 0 is none' bash -c '! [[ -s $1 ]]' _ "$work/pkg.jsonl"
  command rm -f "$pkgbin/needs-restarting"
fi
# The wrapper gives its command a terminal, as on a host, and prints its pid first.
python=$(command -v python3)
in_color=$'\e[1;36m' plain=$'\e[0m'
shown() {
  env -u NO_COLOR -u PLAYBASH_NO_COLOR "${@:2}" PATH="$pkgbin" PLAYBASH_LIBS="$libs" \
    PLAYBASH_REPORT="$work/pkg.jsonl" "$python" -u "$wrapper" bash -c 'set -e
      source "$PLAYBASH_LIBS/playbash.sh"; source "$PLAYBASH_LIBS/playbash-pkg.sh"; '"$1" \
    </dev/null 2>&1 | sed 1d | tr -d '\r'
}
brew_section='playbash_section tools playbash_pkg_upgrade brew -y'
check 'a section prints its name, then its command lines' \
  test "$(pkg "$brew_section")" = $'\ntools\nbrew update\nbrew upgrade -y'
check 'in bold cyan on a terminal' test "$(shown "$brew_section")" = \
  $'\n'"${in_color}tools$plain"$'\n'"${in_color}brew update$plain"$'\n'"${in_color}brew upgrade -y$plain"
check 'and plain there with NO_COLOR' \
  test "$(shown "$brew_section" NO_COLOR=)" = $'\ntools\nbrew update\nbrew upgrade -y'
check 'or PLAYBASH_NO_COLOR' \
  test "$(shown "$brew_section" PLAYBASH_NO_COLOR=1)" = $'\ntools\nbrew update\nbrew upgrade -y'
check 'a command line whose output is captured keeps its color' \
  test "$(stub softwareupdate 'echo none' && shown 'playbash_pkg_upgrade softwareupdate')" = \
  "${in_color}softwareupdate -l$plain"$'\nnone'
check 'an event shown by hand is plain with NO_COLOR too' \
  test "$(shown 'unset PLAYBASH_REPORT; playbash_info hello' NO_COLOR=1)" = 'INFO   hello'

printf '=== macOS updates ===\n'
# The list is what softwareupdate printed on macOS 27.2.1. The stub's download
# takes a moment, so a step that waits for it shows.
sw_list() { # usage: sw_list [tools] [macos] [upgrade]
  printf 'Software Update Tool\n\nFinding available software\n' >|"$work/sw-list"
  local update
  for update in "$@"; do
    case $update in
      tools) printf '* Label: Command Line Tools for Xcode 27.4-27.4\n\tTitle: Command Line Tools for Xcode 27.4, Version: 27.4, Size: 525423KiB, Recommended: YES, \n' ;;
      macos) printf '* Label: macOS 27.4-26D55\n\tTitle: macOS 27.4, Version: 27.4, Size: 6294149KiB, Recommended: YES, Action: restart, \n' ;;
      upgrade) printf '* Label: macOS 28.0-27A10\n\tTitle: macOS 28.0, Version: 28.0, Size: 9294149KiB, Recommended: YES, Action: restart, \n' ;;
    esac
  done >>"$work/sw-list"
}
stub softwareupdate "echo \"softwareupdate \$*\" >>'$work/sw-log'
case \$1 in
  -l) cat '$work/sw-list'; exit \"\$(cat '$work/sw-list-rc')\" ;;
  -i) exit \"\$(cat '$work/sw-install-rc')\" ;;
  -d)
    if read -r line; then echo \"input: \$line\"; fi >'$work/sw-input'
    printf 'Software Update Tool\\n\\nFinding available software\\nDownloading macOS 27.4\\n\\n'
    mode=\$(cat '$work/sw-mode')
    if [ \"\$mode\" != refused ]; then printf 'Downloading: 0.10%%\\rDownloading: 34.25%%\\r'; sleep 3; fi
    if [ \"\$mode\" = cut ]; then echo done >'$work/sw-done'; exit 143; fi
    if [ \"\$mode\" = whole ]; then printf 'Downloading: 100.00%%\\r'; fi
    echo 'Failed to download & prepare update: Error Domain=SUOSUNotificationManagerErrorDomain Code=104 \\\"(null)\\\" UserInfo={NSUnderlyingError=0x7c70dad830 {Error Domain=com.apple.LocalAuthentication Code=-1 \\\"Password rejected (3)\\\"}}'
    echo done >'$work/sw-done'
    exit 1
    ;;
esac"
echo 0 >|"$work/sw-list-rc"
echo 0 >|"$work/sw-install-rc"
echo whole >|"$work/sw-mode"
sw_step() { pkg 'playbash_section softwareupdate playbash_pkg_upgrade softwareupdate; playbash_section_report' || true; }
sw_said() { grep -qF "\"msg\":\"$1\"" "$work/pkg.jsonl"; }
sw_quiet() { ! grep -q '"level":"action"' "$work/pkg.jsonl" 2>/dev/null; }
sw_downloads() { grep -c '^softwareupdate -d' "$pkglog" || true; }
sw_finished() { # the stub's download, waited for by its own mark
  local i
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do
    [[ ! -e $work/sw-done ]] || return 0
    sleep 0.5
  done
  return 1
}

sw_list tools
sw_step >/dev/null
check 'an update that needs no restart installs, by its label' \
  test "$(logged)" = 'softwareupdate -l|softwareupdate -i Command Line Tools for Xcode 27.4-27.4'
check 'with nothing to report' sw_quiet
sw_list tools macos
command rm -f "$work/sw-done"
sw_step >/dev/null
check 'one that restarts the Mac is not installed' bash -c '! grep "^softwareupdate -i" "$1" | grep -q macOS' _ "$pkglog"
check 'the others are' grep -qx 'softwareupdate -i Command Line Tools for Xcode 27.4-27.4' "$pkglog"
check 'its download starts, and the step does not wait for it' test ! -e "$work/sw-done"
check 'which is reported' sw_said 'macOS 27.4 started downloading in the background'
sw_step >/dev/null
check 'a run meanwhile starts no second one' test "$(sw_downloads)" = 0
check 'and says it goes on' sw_said 'macOS 27.4 is still downloading'
check 'the download ends' sw_finished
check 'asked for no password, and was given none' test ! -s "$work/sw-input"
check 'by name, as the user' grep -qx "softwareupdate -d macOS 27.4-26D55 --user $(id -un) --stdinpass" "$work/sw-log"
sw_step >/dev/null
check 'after it the update is reported as a waiting restart' sw_said 'macOS 27.4 waits to be installed'
check 'of the reboot kind' grep -q '"kind":"reboot"' "$work/pkg.jsonl"
check 'and is not downloaded again' test "$(sw_downloads)" = 0
check 'a password rejected after the whole download is no warning' bash -c '! grep -q "\"level\":\"warn\"" "$1"' _ "$work/pkg.jsonl"
for mode in refused cut; do
  sw_list
  sw_step >/dev/null
  sw_list macos
  echo "$mode" >|"$work/sw-mode"
  command rm -f "$work/sw-done"
  sw_step >/dev/null
  if [[ $mode == refused ]]; then
    check 'a password refused before the download is a warning at once' sw_said 'macOS 27.4 did not start downloading: password rejected'
  else
    check 'a download cut short ends' sw_finished
    sw_step >/dev/null
    check 'and says where it stopped' sw_said 'macOS 27.4 stopped downloading at 34.25%'
  fi
  check 'with the update still reported' sw_said 'macOS 27.4 waits to be installed'
  sw_step >/dev/null
  check 'the warning is given once' bash -c '! grep -q "\"level\":\"warn\"" "$1"' _ "$work/pkg.jsonl"
  check 'and the download not tried again' test "$(sw_downloads)" = 0
done
echo whole >|"$work/sw-mode"
sw_list
sw_step >/dev/null
check 'once installed there is nothing to report' sw_quiet
sw_list macos
command rm -f "$work/sw-done"
shown 'playbash_section softwareupdate playbash_pkg_upgrade softwareupdate' >/dev/null || true
check 'the run under the wrapper ends first' test ! -e "$work/sw-done"
check 'and the download outlives it' sw_finished
sw_list
sw_step >/dev/null
sw_list macos upgrade
sw_step >/dev/null
check 'of two, neither is downloaded' test "$(sw_downloads)" = 0
check 'and both are reported' bash -c 'grep -q "macOS 27.4 waits" "$1" && grep -q "macOS 28.0 waits" "$1"' _ "$work/pkg.jsonl"
sw_list tools macos
echo 1 >|"$work/sw-list-rc"
sw_step >/dev/null
check 'a list that fails fails the section' sw_said 'failed (exit 1)'
check 'and nothing is installed' test "$(logged)" = 'softwareupdate -l'
echo 0 >|"$work/sw-list-rc"
echo 1 >|"$work/sw-install-rc"
command rm -f "$work/sw-done"
sw_step >/dev/null
check 'an install that fails fails it too' sw_said 'failed (exit 1)'
check 'and the waiting update is still reported' sw_said 'macOS 27.4 started downloading in the background'
check 'the last download ends' sw_finished
command rm -f "$pkgbin/softwareupdate"
example() {
  command rm -f "$pkglog" "$work/pkg.jsonl"
  PATH="$pkgbin" PLAYBASH_LIBS="$libs" PLAYBASH_REPORT="$work/pkg.jsonl" "$source_dir/examples/$1" >/dev/null 2>&1
}
check 'the daily example upgrades with every manager here' example daily
check 'brew among them' grep -qxF 'brew upgrade -y' "$pkglog"
stub apt '[ "$1" = update ] && exit 100; exit 0'
check 'a manager that fails fails the run' fails example daily
check 'in its own section only' grep -qF '"msg":"section failures: apt"' "$work/pkg.jsonl"
check 'and the rest still run' grep -qxF 'flatpak update -y' "$pkglog"
stub apt
stub fwupdmgr
check 'the weekly example adds firmware' example weekly
check 'and reports the updates fwupd lists, applying none' bash -c \
  'grep -qF "firmware updates are available" "$1" && ! grep -q "fwupdmgr update" "$2"' _ "$work/pkg.jsonl" "$pkglog"
check 'the clean example cleans with every manager here' example clean
check 'flatpak among them' grep -qxF 'flatpak uninstall --unused -y' "$pkglog"

printf '=== the package ===\n'
check '--version prints the version package.json carries' \
  test "$(playbash --version)" = "playbash $(node -p "require('$source_dir/package.json').version")"
check '--bash-completion prints the script beside the modules' \
  test "$(playbash --bash-completion)" = "$(<"$src/completion.bash")"
check '--libs prints the folder of the helper and the package-manager steps' \
  test "$(playbash --libs)" = "$libs"
check 'which a script outside a run sources from there' bash -c \
  'PATH="$1:$PATH"; d=$(playbash --libs) && source "$d/playbash.sh" && source "$d/playbash-pkg.sh" &&
    type playbash_section playbash_pkg_upgrade >/dev/null' _ "$HOME/.local/bin"
out=$(playbash doctor || true)
check 'doctor finds the helper beside the package' matches "$out" "✓ playbash\.sh +$libs/playbash\.sh\$"
check 'and the wrapper' matches "$out" "✓ PTY wrapper +$libs/playbash-wrap\.py\$"

# /bin/bash is Apple's 3.2 on a Mac, whatever bash comes first on PATH there.
system_bash_section() {
  PLAYBASH_LIBS="$libs" /bin/bash -c 'set -euo pipefail; source "$PLAYBASH_LIBS/playbash.sh"
    playbash_section one true; playbash_section_report' >/dev/null 2>&1
}
check 'the helper runs a section under /bin/bash, 3.2 on a Mac' system_bash_section

printf '\n%d passed, %d failed\n' "$pass" "$fail"
((fail == 0))
