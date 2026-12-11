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
# root runs through doas where doas is set up (/etc/doas.conf), else sudo,
# and directly when already root. The command lines never change, so a
# passwordless sudo or doas rule can name each one exactly. Runs under
# bash 3.2, Apple's /bin/bash.

# The managers in the order a run takes them: the system's own first, then
# Homebrew and the app stores.
_PLAYBASH_PKG_UPGRADE='apt dnf zypper pacman apk softwareupdate brew mas flatpak snap'
_PLAYBASH_PKG_CLEAN='apt dnf brew flatpak'

_playbash_pkg_run() {
  printf '+ %s\n' "$*"
  "$@"
}

_playbash_pkg_root() {
  if [ "$(id -u)" -eq 0 ]; then
    _playbash_pkg_run "$@"
  elif command -v doas >/dev/null 2>&1 && [ -f /etc/doas.conf ]; then
    _playbash_pkg_run doas "$@"
  else
    _playbash_pkg_run sudo "$@"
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

# softwareupdate reports a restart in its output, and installs without one.
_playbash_pkg_softwareupdate() {
  local out rc=0
  out=$(mktemp "${TMPDIR:-/tmp}/playbash-softwareupdate.XXXXXX") || return
  _playbash_pkg_run softwareupdate -i -a 2>&1 | tee "$out" || rc=$?
  if grep -qiE '(restart|reboot) (required|recommended|needed)' "$out"; then
    playbash_reboot "a macOS update waits for a restart"
  fi
  rm -f "$out"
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
