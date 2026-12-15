# playbash bash completion — sourced from ~/.bashrc

# Complete the comma-separated target list in $1 by its last item: a host,
# a group, or @self, with an optional leading - that removes it.
__playbash_complete_targets() {
  local cur=$1 prefix="" last=$1 sign="" m
  if [[ "$cur" == *,* ]]; then
    prefix="${cur%,*},"
    last="${cur##*,}"
  fi
  if [[ "$last" == -* ]]; then
    sign="-"
    last="${last#-}"
  fi
  COMPREPLY=()
  while IFS= read -r m; do
    [[ -n "$m" ]] && COMPREPLY+=( "${prefix}${sign}${m}" )
  done < <(compgen -W "$(playbash __complete-targets 2>/dev/null)" -- "$last")
  compopt -o nospace 2>/dev/null
}

# How many arguments stand between the subcommand $1 and the cursor, in
# `position`: the options and their values aside.
__playbash_position() {
  local i word skip=
  position=0
  for ((i = 1; i < COMP_CWORD; ++i)); do
    word="${COMP_WORDS[i]}"
    if [[ -n "$skip" ]]; then skip=; continue; fi
    case "$word" in
      "$1") ;;
      -n|--lines|-p|--parallel) skip=1 ;;
      -*) ;;
      *) ((++position)) ;;
    esac
  done
}

# Files, and folders with a trailing / to go on from.
__playbash_complete_files() {
  COMPREPLY=( $(compgen -f -- "$1") )
  compopt -o filenames 2>/dev/null
}

_playbash() {
  local cur prev
  COMPREPLY=()
  cur="${COMP_WORDS[COMP_CWORD]}"
  prev="${COMP_WORDS[COMP_CWORD-1]}"

  local subcommands="run push debug exec put get list hosts log doctor"

  # Anything before the subcommand is options.
  local subcommand=""
  local i
  for ((i = 1; i < COMP_CWORD; i++)); do
    case "${COMP_WORDS[i]}" in
      run|push|debug|exec|put|get|list|hosts|log|doctor)
        subcommand="${COMP_WORDS[i]}"
        break
        ;;
    esac
  done

  # No subcommand yet → complete on the subcommand list (or top-level options).
  if [[ -z "$subcommand" ]]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=( $(compgen -W "--bash-completion --libs -v --version -h --help" -- "$cur") )
    else
      COMPREPLY=( $(compgen -W "$subcommands" -- "$cur") )
    fi
    return
  fi

  local options="-p --parallel --sudo -N --no-precheck -h --help"
  case "$subcommand" in
    list|hosts|doctor)
      if [[ "$cur" == -* ]]; then
        COMPREPLY=( $(compgen -W "-h --help" -- "$cur") )
      fi
      return
      ;;
    log)
      __playbash_complete_files "$cur"
      return
      ;;
    exec) options="-n --lines -p --parallel --sudo -N --no-precheck -h --help" ;;
    run|debug|push) options="-n --lines -p --parallel --sudo --report -N --no-precheck -h --help" ;;
  esac

  # These take a number, with nothing to offer.
  case "$prev" in -n|--lines|-p|--parallel) return ;; esac
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$options" -- "$cur") )
    return
  fi

  local position
  __playbash_position "$subcommand"
  if [[ $position -eq 0 ]]; then
    __playbash_complete_targets "$cur"
    return
  fi
  case "$subcommand" in
    put|get)
      # A remote path too is completed with this machine's files: most hosts of
      # a fleet look alike, and asking one takes an ssh call for each Tab.
      if [[ $position -le 2 ]]; then __playbash_complete_files "$cur"; fi
      ;;
    push)
      if [[ $position -eq 1 ]]; then __playbash_complete_files "$cur"; fi
      ;;
    run|debug)
      if [[ $position -ne 1 ]]; then return; fi
      if [[ "$cur" == */* ]]; then
        __playbash_complete_files "$cur"
      else
        COMPREPLY=( $(compgen -W "$(playbash __complete-playbooks 2>/dev/null)" -- "$cur") )
      fi
      ;;
  esac
}

complete -F _playbash playbash
