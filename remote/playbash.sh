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
# Under the runner, which sets $PLAYBASH_REPORT, each event goes to that file as
# a line of JSON. By hand it prints to stderr. No helper fails the playbook.
# Nothing locks the file, so a helper in a background job can garble it.
#
# Not built on options.bash, whose color files need bash 4.

: "${PLAYBASH_LIBS:=$HOME/.cache/playbash-staging}"
: "${PLAYBASH_STEP:=}"
: "${PLAYBASH_SECTION:=}"

_playbash_report_broken=

# Under the runner (PLAYBASH_HOST set), a SIGINT is a Ctrl-C at its live view
# and ends only the running section: the section's subshell resets the trap and
# dies, and this shell goes on. By hand, Ctrl-C ends the playbook, also when the
# running command handles it and so ends by itself.
if [ -n "${PLAYBASH_HOST:-}" ]; then
  trap : INT
else
  trap 'trap - INT; kill -INT $$' INT
fi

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
  _playbash_c_warn=$'\033[38;5;208m'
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

# One event: a level, a message, and --kind and --target. Anything else is ignored.
_playbash_emit() {
  local level=$1 msg=$2
  shift 2
  local target= kind=
  while [ $# -gt 0 ]; do
    case $1 in
      --target) target=$2; shift 2 ;;
      --kind)   kind=$2;   shift 2 ;;
      *)        shift ;;
    esac
  done

  if [ -n "${PLAYBASH_REPORT:-}" ] && [ -z "$_playbash_report_broken" ]; then
    local line='{"level":"'$level'","msg":"'$(_playbash_json_escape "$msg")'"'
    [ -n "$kind" ]          && line+=',"kind":"'$(_playbash_json_escape "$kind")'"'
    [ -n "$target" ]        && line+=',"target":"'$(_playbash_json_escape "$target")'"'
    [ -n "$PLAYBASH_STEP" ] && line+=',"step":"'$(_playbash_json_escape "$PLAYBASH_STEP")'"'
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

# stty on the terminal this runs on; without one, nothing.
_playbash_tty() {
  { stty "$@" </dev/tty; } 2>/dev/null || true
}

# The same to change its settings, and to show the cursor. Only in the
# foreground, since a background job that sets the terminal is stopped.
_playbash_tty_set() {
  case $(ps -o stat= -p $$ 2>/dev/null) in
    *+*) _playbash_tty "$@"; { printf '\033[?25h' >/dev/tty; } 2>/dev/null || true ;;
  esac
}

# In a terminal that an earlier command left raw, Ctrl-C sends no signal, and a
# line starts where the last one ended.
case $(_playbash_tty -a) in
  *-isig*) _playbash_tty_set isig icanon iexten echo opost icrnl ;;
esac

# `playbash_section NAME CMD [ARGS...]` prints NAME as a heading and runs CMD, a
# function or a program, in a subshell with `set -e`. A failure is an event, and
# the playbook goes on; `playbash_section_report`, as its last command, then
# fails it.
#
# A section that CMD runs, in this script or in one it starts, goes by its
# full name, OUTER/NAME: $PLAYBASH_SECTION carries OUTER to it.
_PLAYBASH_FAILED_SECTIONS=()

playbash_section() {
  local outer=$PLAYBASH_SECTION
  local name=${outer:+$outer/}$1; shift
  local prev_step=$PLAYBASH_STEP
  export PLAYBASH_SECTION=$name
  playbash_step "$name"

  # Bash ignores `set -e` in a subshell whose status is tested, as in
  # `(...) || rc=$?`, so this one runs by itself with our own -e off.
  local rc=0
  local prev_e=
  case $- in *e*) prev_e=1 ;; esac
  set +e
  local tty
  tty=$(_playbash_tty -g)
  printf '\n'
  _playbash_show "$name"
  _playbash_mark start
  ( set -e; "$@" )
  rc=$?
  if [ "$(_playbash_tty -g)" != "$tty" ]; then _playbash_tty_set "$tty"; fi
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

# `playbash_local [NAME]` sources ~/.config/playbash/local/NAME.sh when this
# host has one, so that a machine can add sections to a fleet playbook which
# never names it. NAME is the playbook's own by default (playbash-daily →
# daily.sh); a folder's main.sh has to pass it. A file that does not parse is
# skipped, and one that fails counts as a failed section named `local`.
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

# The status of the sections so far, for a playbook's last command: 1 when one
# failed. The event names the section this script runs in, whose own failure
# the runner then leaves out as already told.
playbash_section_report() {
  if (( ${#_PLAYBASH_FAILED_SECTIONS[@]} == 0 )); then
    return 0
  fi
  local list
  list=$(printf ', %s' "${_PLAYBASH_FAILED_SECTIONS[@]}")
  _playbash_emit error "section failures: ${list:2}" --kind summary --target "$PLAYBASH_SECTION"
  return 1
}

# Start counting again, for a script with several groups of sections.
playbash_section_reset() {
  _PLAYBASH_FAILED_SECTIONS=()
}
