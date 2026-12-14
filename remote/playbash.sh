# playbash.sh — helper library sourced by playbash playbooks.
#
# Usage from a playbook:
#
#     #!/usr/bin/env bash
#     source "${PLAYBASH_LIBS:-$HOME/.cache/playbash-staging}/playbash.sh"
#     playbash_step "package-upgrade"
#     playbash_warn "package X held back" --target apt
#     playbash_reboot "kernel updated to 6.17.2"
#
# When $PLAYBASH_REPORT is set (the runner sets it), helpers append a JSON
# object per line to that file. When unset (manual debugging), helpers
# pretty-print to stderr instead. Either way, helpers never fail the
# playbook — they swallow their own errors.
#
# Note: this library does not use flock. Playbooks are single-process; if
# one ever forks helper calls into background jobs with `&`, it must
# serialize them itself.
#
# Note: this library deliberately does NOT depend on options.bash, whose
# color files need bash 4; the few colors used here are written out below.

: "${PLAYBASH_LIBS:=$HOME/.cache/playbash-staging}"
: "${PLAYBASH_STEP:=}"
: "${PLAYBASH_SECTION:=}"

_playbash_report_broken=

# Ctrl-C ends only the running section: a section's subshell resets the trap
# and dies, and this shell runs the trap once the subshell exits, then goes on.
# Run directly, a second press within 2 s ends the whole playbook; signals that
# arrive together run the trap once, so it ends the group with SIGTERM rather
# than re-raising SIGINT. Under the runner (PLAYBASH_HOST set) every SIGINT is
# one press the runner forwarded, and the runner itself cancels on a second.
_playbash_int_at=-100
_playbash_on_int() {
  if [ -z "${PLAYBASH_HOST:-}" ] && (( SECONDS - _playbash_int_at <= 2 )); then
    trap - INT TERM
    kill -TERM 0
  fi
  _playbash_int_at=$SECONDS
}
trap _playbash_on_int INT

# Whether descriptor $1 takes colors, by the rule src/output.js applies.
_playbash_colors() {
  [ -t "$1" ] && [ -z "${NO_COLOR+x}${PLAYBASH_NO_COLOR+x}" ]
}

# A section's heading, or a command line about to run.
_playbash_show() {
  if _playbash_colors 1; then
    printf '\033[1;36m%s\033[0m\n' "$*"
  else
    printf '%s\n' "$*"
  fi
}

# Marks a section's start, and a failed one's end, in a run's output, so the
# summary can show its last lines. Terminals ignore an OSC they don't know.
_playbash_mark() {
  if [ -n "${PLAYBASH_HOST:-}" ] && [ -t 1 ]; then
    printf '\033]7273;%s\007' "$1"
  fi
}

if _playbash_colors 2; then
  _playbash_c_reset=$'\033[0m'
  _playbash_c_dim=$'\033[2m'
  _playbash_c_info=$'\033[36m'
  _playbash_c_warn=$'\033[33m'
  _playbash_c_error=$'\033[31m'
  _playbash_c_action=$'\033[35m'
else
  _playbash_c_reset=
  _playbash_c_dim=
  _playbash_c_info=
  _playbash_c_warn=
  _playbash_c_error=
  _playbash_c_action=
fi

# JSON-escape a string.
_playbash_json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\b'/\\b}
  s=${s//$'\f'/\\f}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/\\r}
  s=${s//$'\t'/\\t}
  # any other control character, such as the ESC of a color in a tool's output
  if [[ $s == *[[:cntrl:]]* ]]; then
    local out= c i
    for ((i = 0; i < ${#s}; ++i)); do
      c=${s:i:1}
      [[ $c == [[:cntrl:]] ]] && printf -v c '\\u%04x' "'$c"
      out+=$c
    done
    s=$out
  fi
  printf '%s' "$s"
}

# Pretty-print fallback when there is no sidecar to write to.
_playbash_pretty() {
  local level=$1 msg=$2 kind=$3 target=$4
  local color label
  case $level in
    info)   color=$_playbash_c_info;   label="INFO  " ;;
    warn)   color=$_playbash_c_warn;   label="WARN  " ;;
    error)  color=$_playbash_c_error;  label="ERROR " ;;
    action) color=$_playbash_c_action; label="ACTION" ;;
    *)      color=;                    label=$level ;;
  esac
  local prefix="${color}${label}${_playbash_c_reset}"
  [ -n "$kind" ]          && prefix+=" ${color}${kind}${_playbash_c_reset}"
  [ -n "$PLAYBASH_STEP" ] && prefix+=" ${_playbash_c_dim}[${PLAYBASH_STEP}]${_playbash_c_reset}"
  local suffix=
  [ -n "$target" ] && suffix=" ${_playbash_c_dim}(${target})${_playbash_c_reset}"
  printf '%s %s%s\n' "$prefix" "$msg" "$suffix" >&2
}

# Internal: emit one event. Args: level, msg, then optional --target X --data JSON --kind K.
#
# Contract: --target and --kind are plain strings (escaped as JSON strings on
# emission). --data is a pre-formed JSON value — a number, a JSON object, a
# JSON array, etc. — and is inserted verbatim into the sidecar line. Callers
# passing --data are responsible for producing valid JSON; the helper does
# NOT escape it. No built-in playbash_* function exposes --data today, so
# this is a latent extension point for custom emitters.
_playbash_emit() {
  local level=$1 msg=$2
  shift 2
  local target= data= kind=
  while [ $# -gt 0 ]; do
    case $1 in
      --target) target=$2; shift 2 ;;
      --data)   data=$2;   shift 2 ;;
      --kind)   kind=$2;   shift 2 ;;
      *)        shift ;;
    esac
  done

  if [ -n "${PLAYBASH_REPORT:-}" ] && [ -z "$_playbash_report_broken" ]; then
    local ts
    ts=$(date -Iseconds 2>/dev/null || date)
    local line='{"ts":"'$(_playbash_json_escape "$ts")'","level":"'$level'","msg":"'$(_playbash_json_escape "$msg")'"'
    [ -n "$kind" ]          && line+=',"kind":"'$(_playbash_json_escape "$kind")'"'
    [ -n "$target" ]        && line+=',"target":"'$(_playbash_json_escape "$target")'"'
    [ -n "$PLAYBASH_STEP" ] && line+=',"step":"'$(_playbash_json_escape "$PLAYBASH_STEP")'"'
    [ -n "$data" ]          && line+=',"data":'"$data"
    line+='}'
    if ! printf '%s\n' "$line" >> "$PLAYBASH_REPORT" 2>/dev/null; then
      _playbash_report_broken=1
      printf '%splaybash:%s report file %s is unwritable; falling back to stderr\n' \
        "$_playbash_c_warn" "$_playbash_c_reset" "$PLAYBASH_REPORT" >&2
      _playbash_pretty "$level" "$msg" "$kind" "$target"
    fi
  else
    _playbash_pretty "$level" "$msg" "$kind" "$target"
  fi
}

# Public API.

playbash_info()  { _playbash_emit info  "$@" || true; }
playbash_warn()  { _playbash_emit warn  "$@" || true; }
playbash_error() { _playbash_emit error "$@" || true; }

playbash_action() {
  local kind=$1; shift
  local msg=$1;  shift
  _playbash_emit action "$msg" --kind "$kind" "$@" || true
}

playbash_reboot() {
  local msg=$1; shift
  playbash_action reboot "$msg" "$@"
}

playbash_step() {
  PLAYBASH_STEP=$1
  export PLAYBASH_STEP
}

# Section runner with failure isolation.
#
# `playbash_section NAME CMD [ARGS...]` prints NAME as a heading, then runs
# CMD (a function or any executable) in a subshell so its `set -e` semantics
# fail-fast inside without aborting the orchestrator. Failures append to
# `_PLAYBASH_FAILED_SECTIONS`; pass `playbash_section_report` as the
# script's last command to print the summary and propagate non-zero exit
# when any section failed.
#
# A section that CMD runs, in this script or in one it starts, goes by its
# full name, OUTER/NAME: $PLAYBASH_SECTION carries OUTER to it.
#
# The subshell inherits the parent's set-options, functions, and env
# vars; modifications inside it (variables, traps) don't leak back.
#
# `||` in the call below is the safe pattern: the subshell's failure
# status is consumed by the OR-list, so the orchestrator's `set -e`
# doesn't trigger.
_PLAYBASH_FAILED_SECTIONS=()

playbash_section() {
  local outer=$PLAYBASH_SECTION
  local name=${outer:+$outer/}$1; shift
  local prev_step=$PLAYBASH_STEP
  export PLAYBASH_SECTION=$name
  playbash_step "$name"

  # Bash gotcha: a subshell invoked via `() || rc=$?` runs in a context
  # where set -e is "being ignored", which silently disables fail-fast
  # for every command inside — even if you re-set it. The workaround is
  # to run the subshell as a STANDALONE statement (parent's -e off),
  # explicitly enable -e inside the subshell, then capture $? and
  # restore the parent's prior -e state.
  local rc=0
  local prev_e=
  case $- in *e*) prev_e=1 ;; esac
  set +e
  printf '\n'
  _playbash_show "$name"
  _playbash_mark start
  ( set -e; "$@" )
  rc=$?
  [ $rc -eq 0 ] || _playbash_mark "failed;$name"
  [ -n "$prev_e" ] && set -e

  if [ $rc -eq 130 ]; then
    _PLAYBASH_FAILED_SECTIONS+=("$name")
    playbash_warn "interrupted" --kind section --target "$name"
  elif [ $rc -ne 0 ]; then
    _PLAYBASH_FAILED_SECTIONS+=("$name")
    playbash_warn "failed (exit $rc)" --kind section --target "$name"
  fi
  export PLAYBASH_SECTION=$outer
  PLAYBASH_STEP=$prev_step
  export PLAYBASH_STEP
  return 0
}

# Host-local additions.
#
# `playbash_local [NAME]` sources ~/.config/playbash/local/NAME.sh when this
# host has one, so a machine can add sections to a fleet playbook without
# the repository naming it; the file stays on the host, like the inventory.
# NAME defaults to the playbook's own name: its file name without the
# `playbash-` prefix and a `.sh` extension (`playbash-daily` → daily.sh).
# A directory playbook, whose entry is main.sh, passes NAME.
#
# Sourced, so the file's playbash_section calls join this run's summary and
# failure count. A file that does not parse is skipped, and a non-zero exit
# from the file itself counts as a failed section named `local`; either way
# the rest of the playbook runs. Same set -e handling as playbash_section.
playbash_local() {
  local name=${1:-${0##*/}}
  name=${name#playbash-}
  name=${name%.sh}
  local file="$HOME/.config/playbash/local/$name.sh"
  [ -f "$file" ] || return 0

  if ! bash -n "$file" 2>/dev/null; then
    _PLAYBASH_FAILED_SECTIONS+=(local)
    playbash_error "local additions skipped: syntax error" --target "$file"
    return 0
  fi
  playbash_info "local additions" --target "$file"

  local rc=0
  local prev_e=
  case $- in *e*) prev_e=1 ;; esac
  set +e
  # shellcheck source=/dev/null
  source "$file"
  rc=$?
  [ -n "$prev_e" ] && set -e

  if [ $rc -ne 0 ]; then
    _PLAYBASH_FAILED_SECTIONS+=(local)
    playbash_warn "local additions failed (exit $rc)" --kind section --target "$file"
  fi
  return 0
}

# Print final section summary. Returns 0 if no failures, 1 otherwise.
# Suitable as the last line of a playbook — the non-zero exit signals
# upstream that at least one section failed, while letting all other
# sections run to completion. The event names the section this script runs
# in, whose own failure the runner then leaves out as already told.
playbash_section_report() {
  if (( ${#_PLAYBASH_FAILED_SECTIONS[@]} == 0 )); then
    return 0
  fi
  local list
  list=$(printf ', %s' "${_PLAYBASH_FAILED_SECTIONS[@]}")
  _playbash_emit error "section failures: ${list:2}" --kind summary --target "$PLAYBASH_SECTION"
  return 1
}

# Clear the failed-section accumulator. Use only if you want multiple
# independent groups within one script; otherwise each script invocation
# starts with an empty array via the declaration above.
playbash_section_reset() {
  _PLAYBASH_FAILED_SECTIONS=()
}
