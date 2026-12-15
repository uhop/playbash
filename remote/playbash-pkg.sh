# playbash-pkg.sh — package-manager steps for playbooks and maintenance
# scripts: refresh and upgrade, clean, and a pending-reboot check.
#
# Usage, after playbash.sh:
#
#     source "$PLAYBASH_LIBS/playbash-pkg.sh"
#     for manager in $(playbash_pkg_managers upgrade); do
#       playbash_section "$manager" playbash_pkg_upgrade "$manager" -y
#     done
#     playbash_pkg_reboot_check
#
# Each step prints the command line it runs, then runs it. A step that needs
# root runs through sudo, and directly when already root. The command lines
# never change, so a passwordless rule can name each one exactly. Runs under
# bash 3.2, Apple's /bin/bash.

# The managers in the order a run takes them: the system's own first, then
# Homebrew and the app stores.
_PLAYBASH_PKG_UPGRADE='apt dnf zypper pacman apk softwareupdate brew mas flatpak snap'
_PLAYBASH_PKG_CLEAN='apt dnf brew flatpak'

_playbash_pkg_run() {
  _playbash_show "$@"
  "$@"
}

_playbash_pkg_root() {
  if [ "$(id -u)" -eq 0 ]; then
    _playbash_pkg_run "$@"
  else
    _playbash_show sudo "$@"
    # in command position, so an alias the caller set before sourcing applies
    sudo "$@"
  fi
}

# -y, or nothing; any other second argument is a caller's mistake.
_playbash_pkg_yes() {
  case ${1:-} in
    '' | -y) return 0 ;;
  esac
  printf 'playbash-pkg: the second argument is -y or nothing, not "%s"\n' "$1" >&2
  return 2
}

_playbash_pkg_unknown() {
  printf 'playbash-pkg: %s has no %s step\n' "$1" "$2" >&2
  return 2
}

# playbash_pkg_present MANAGER — whether MANAGER is installed here.
playbash_pkg_present() {
  case $1 in
    apt) command -v apt-get >/dev/null 2>&1 && command -v apt >/dev/null 2>&1 ;;
    softwareupdate) [ "$(uname -s)" = Darwin ] && command -v softwareupdate >/dev/null 2>&1 ;;
    *) command -v "$1" >/dev/null 2>&1 ;;
  esac
}

# playbash_pkg_managers upgrade|clean — the managers installed here that
# have that step, in run order, one per line.
playbash_pkg_managers() {
  local list manager
  case ${1:-} in
    upgrade) list=$_PLAYBASH_PKG_UPGRADE ;;
    clean) list=$_PLAYBASH_PKG_CLEAN ;;
    *)
      printf 'playbash_pkg_managers: upgrade or clean, not "%s"\n' "${1:-}" >&2
      return 2
      ;;
  esac
  for manager in $list; do
    if playbash_pkg_present "$manager"; then printf '%s\n' "$manager"; fi
  done
}

# playbash_pkg_upgrade MANAGER [-y] — refresh MANAGER's metadata and upgrade
# what it installed; -y answers its prompts.
playbash_pkg_upgrade() {
  local manager=$1 yes=${2:-}
  _playbash_pkg_yes "$yes" || return
  case $manager in
    apt) _playbash_pkg_root apt update && _playbash_pkg_root apt upgrade $yes ;;
    dnf) _playbash_pkg_root dnf upgrade $yes ;;
    zypper) _playbash_pkg_root zypper refresh && _playbash_pkg_root zypper update $yes ;;
    pacman) _playbash_pkg_root pacman -Syu ${yes:+--noconfirm} ;;
    apk) _playbash_pkg_root apk update && _playbash_pkg_root apk upgrade ;;
    softwareupdate) _playbash_pkg_softwareupdate ;;
    brew) _playbash_pkg_run brew update && _playbash_pkg_run brew upgrade $yes ;;
    mas) _playbash_pkg_run mas upgrade ;;
    flatpak) _playbash_pkg_run flatpak update $yes ;;
    snap) _playbash_pkg_root snap refresh ;;
    *) _playbash_pkg_unknown "$manager" upgrade ;;
  esac
}

# The updates in a `softwareupdate -l` list on stdin, one per line:
# restart or install, the label, and the title, separated by tabs.
_playbash_pkg_macos_list() {
  awk '
    /^[*-] Label: / { label = substr($0, 10) }
    /^[ \t]*Title: / && label != "" {
      title = $0
      sub(/^[ \t]*Title: /, "", title)
      sub(/, Version: .*/, "", title)
      print ($0 ~ /, Action: (restart|shut down)/ ? "restart" : "install") "\t" label "\t" title
      label = ""
    }'
}

# An update that restarts the Mac needs its owner's password to install, so
# the step downloads it in the background and reports that it waits. Each
# one's download is tried once; of several, the person picks which to install.
#
# The download gets an empty password, since a prompt would stop it. macOS
# 27.2.1 checks it only after the download, which Apple doesn't document, so
# the output decides: progress is a download that began, and an end without
# it is one that was refused.
_playbash_pkg_macos_wait() { # LABEL TITLE
  local state=$HOME/.cache/playbash/macos-download tried='' pid='' seconds=60
  local log=$state.log
  if [ -e "$state" ]; then IFS=$'\t' read -r tried pid <"$state" || true; fi
  if [ "$tried" != "$1" ]; then
    local args
    args=(-d "$1" --user "$(id -un)" --stdinpass)
    _playbash_show softwareupdate "${args[@]}"
    mkdir -p "${state%/*}"
    # a process group of its own: the wrapper stops the playbook's at its end
    set -m
    (trap '' HUP; exec softwareupdate "${args[@]}") </dev/null >|"$log" 2>&1 &
    pid=$!
    set +m
    printf '%s\t%s\n' "$1" "$pid" >|"$state"
    until grep -q '^Downloading: ' <<<"$(tr '\r' '\n' <"$log")"; do
      kill -0 "$pid" 2>/dev/null || break
      if [ "$seconds" -eq 0 ]; then
        playbash_action download "$2 was asked to download, with no progress yet"
        return 0
      fi
      sleep 1
      seconds=$((seconds - 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      playbash_action download "$2 started downloading in the background"
      return 0
    fi
  fi
  case $(ps -p "$pid" -o args= 2>/dev/null) in
    *softwareupdate*)
      playbash_action download "$2 is still downloading"
      return 0
      ;;
  esac
  _playbash_pkg_macos_outcome "$log" "$2"
  playbash_reboot "$2 waits to be installed"
}

# Warns once about a download that did not finish. A password rejected after
# the whole download is the empty one, and leaves the download in place.
_playbash_pkg_macos_outcome() { # LOG TITLE
  local lines percent reason
  if [ ! -e "$1" ]; then return 0; fi
  lines=$(tr '\r' '\n' <"$1")
  rm -f "$1"
  if grep -qE '^Downloaded|^Downloading: 100' <<<"$lines"; then return 0; fi
  percent=$(sed -n 's/^Downloading: *//p' <<<"$lines" | tail -1)
  # to a file, its errors come before its first lines
  reason=$(sed -e '/^Downloading/d' -e '/^Software Update Tool$/d' -e '/^Finding available software$/d' \
    -e '/^[[:space:]]*$/d' <<<"$lines" | tail -1)
  case $reason in *'Password rejected'*) reason='password rejected' ;; esac
  if [ -n "$percent" ]; then percent="stopped downloading at $percent"; fi
  playbash_warn "$2 ${percent:-did not start downloading}${reason:+: ${reason:0:120}}"
}

_playbash_pkg_softwareupdate() {
  local out kind label title rc=0
  local plain waits titles
  plain=() waits=() titles=()
  _playbash_show softwareupdate -l
  out=$(softwareupdate -l 2>&1) || rc=$?
  printf '%s\n' "$out"
  if [ "$rc" -ne 0 ]; then return "$rc"; fi
  while IFS=$'\t' read -r kind label title; do
    case $kind in
      install) plain+=("$label") ;;
      restart) waits+=("$label") titles+=("$title") ;;
    esac
  done <<<"$(printf '%s\n' "$out" | _playbash_pkg_macos_list)"
  if [ "${#plain[@]}" -gt 0 ]; then
    _playbash_pkg_run softwareupdate -i "${plain[@]}" || rc=$?
  fi
  case ${#waits[@]} in
    0) rm -f "$HOME/.cache/playbash/macos-download" "$HOME/.cache/playbash/macos-download.log" ;;
    1) _playbash_pkg_macos_wait "${waits[0]}" "${titles[0]}" ;;
    *) for title in "${titles[@]}"; do playbash_reboot "$title waits to be installed"; done ;;
  esac
  return "$rc"
}

# playbash_pkg_clean MANAGER [-y] — remove what MANAGER no longer needs:
# unused dependencies and cached downloads.
playbash_pkg_clean() {
  local manager=$1 yes=${2:-}
  _playbash_pkg_yes "$yes" || return
  case $manager in
    apt) _playbash_pkg_root apt autoremove $yes && _playbash_pkg_root apt autoclean $yes ;;
    dnf) _playbash_pkg_root dnf autoremove $yes && _playbash_pkg_root dnf clean all ;;
    brew) _playbash_pkg_run brew autoremove && _playbash_pkg_run brew cleanup --prune=all --scrub ;;
    flatpak) _playbash_pkg_run flatpak uninstall --unused $yes ;;
    *) _playbash_pkg_unknown "$manager" clean ;;
  esac
}

# playbash_pkg_reboot_check — report a reboot installed updates wait for:
# Debian's /var/run/reboot-required, or Fedora's `needs-restarting -r`,
# which exits 1 for a reboot. Returns 0 either way.
playbash_pkg_reboot_check() {
  if [ -e /var/run/reboot-required ]; then
    local packages
    packages=$(head -1 /var/run/reboot-required.pkgs 2>/dev/null || true)
    playbash_reboot "${packages:+$packages updated; }a reboot is required"
  elif command -v needs-restarting >/dev/null 2>&1; then
    local rc=0
    needs-restarting -r >/dev/null 2>&1 || rc=$?
    if [ "$rc" -eq 1 ]; then playbash_reboot "needs-restarting reports a reboot is required"; fi
  fi
  return 0
}
