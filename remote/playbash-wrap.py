#!/usr/bin/env python3
# playbash-wrap.py — PTY wrapper used by the playbash runner to launch a
# playbook on a host with a real controlling terminal AND robust
# cleanup of the bash subtree on parent disconnect.
#
# Usage: python3 -u playbash-wrap.py <playbook-path> [args...]
#
# The wrapper:
#   1. pty.forks and execvps the playbook in the child (gets its own
#      session/process group via setsid, so killpg reaches the entire
#      subtree — bash, sudo, apt, anything it spawns).
#   2. In the parent, polls the PTY master in one select.poll call with
#      a 1-second tick. On every wake, probes fd 1 with a zero-byte write
#      to detect parent-pipe-close. This is the load-bearing piece: when
#      sshd closes the wrapper's stdout (because the local ssh client
#      died, the operator-side runner killed it, the network dropped,
#      …) the next zero-byte write raises EPIPE — *even when the playbook
#      is silent*, on every platform we run.
#
#      On Linux we could use `poll()` with `POLLHUP` on fd 1 for
#      sub-millisecond latency. We don't, because Python's `select.poll`
#      on macOS is emulated over `select(2)` and does NOT deliver POLLHUP
#      on a closed pipe write end. The macOS-only path would hang
#      forever in `os.read(pty_master)` if the playbook is silent —
#      observed in milestone-11 dogfooding when the operator's stdin-watch
#      detected a sudo prompt and killed the local ssh, but the wrapper
#      on the Mac target sat in poll() and never noticed sshd had closed
#      its stdout. The zero-byte-write probe is uniform across Linux and
#      Darwin and costs one syscall per second of idle time.
#   3. Installs SIGTERM/SIGHUP/SIGINT/SIGPIPE handlers that killpg the
#      bash group, as a belt-and-braces second cleanup path.
#   4. Turns SIGUSR1 into a SIGINT for the playbook's process group: the
#      runner's single Ctrl-C, which ends only the running section.
#   5. Sets PAGER and GIT_PAGER to cat for the playbook, so nothing it
#      runs waits in a pager.
#
# The runner stages it to ~/.cache/playbash-staging/playbash-wrap.py on
# each host and invokes it via:
#
#   ssh host -- 'LC_ALL=C PLAYBASH_REPORT=... PLAYBASH_HOST=... \
#                PLAYBASH_LIBS=~/.cache/playbash-staging COLUMNS=... LINES=... \
#                exec python3 -u ~/.cache/playbash-staging/playbash-wrap.py \
#                              ~/.local/bin/playbash-<name>'
#
# `exec` so python becomes the direct child of sshd's session shell with
# no intermediate bash -c layer that could otherwise absorb a signal.

import os, pty, select, signal, sys, termios, time

if len(sys.argv) < 2:
    sys.stderr.write("usage: playbash-wrap.py <playbook> [args...]\n")
    sys.exit(2)

# A named playbook may legitimately exist on only some hosts, so "not here"
# is a skip, not a failure. Pre-fork so the marker reaches real stdout and
# can't be confused with a playbook that itself exits 127; bare names fall
# through to execvp's PATH search below.
target = sys.argv[1]
if "/" in target and not os.access(target, os.X_OK):
    os.write(1, b"__playbash_wrap_noexec\n")
    sys.exit(127)

# Announce our PID to the runner over stdout BEFORE pty.fork. This is the
# load-bearing piece of the cleanup story under ssh ControlMaster: when
# the operator hits Ctrl+C, the runner sends SIGTERM to its local ssh
# mux client, but the master keeps the underlying TCP connection alive,
# so sshd never observes a disconnect, never SIGHUPs us, and our
# POLLHUP/EPIPE detectors never fire either. The runner uses this PID to
# send a separate `ssh host kill -TERM <pid>` over a fresh channel,
# which kills us directly. The runner strips this line from the
# displayed and logged stream — see runHost in share/playbash/runner.js.
#
# Features follow the PID only when the runner asks for them in
# PLAYBASH_WRAP_FEATURES: a runner that predates them matches the bare
# line exactly. `int` is the SIGUSR1 handler below, installed before the
# line goes out, since SIGUSR1's default action would end the wrapper.
pid = 0
def _interrupt(*_):
    if pid:
        try:
            os.killpg(pid, signal.SIGINT)
        except Exception:
            pass

signal.signal(signal.SIGUSR1, _interrupt)

features = [f for f in os.environ.pop("PLAYBASH_WRAP_FEATURES", "").split() if f == "int"]
try:
    os.write(1, " ".join(["__playbash_wrap_pid", str(os.getpid())] + features).encode() + b"\n")
except OSError:
    pass

pid, fd = pty.fork()
if pid == 0:
    # On the pty a pager starts and waits for a key no one sends.
    # GIT_PAGER beats git's core.pager; PAGER covers the rest.
    os.environ["PAGER"] = "cat"
    os.environ["GIT_PAGER"] = "cat"
    try:
        os.execvp(sys.argv[1], sys.argv[1:])
    except OSError as e:
        # _exit, not exit: a forked child must not run atexit handlers or
        # flush stdio buffers it inherited from the parent.
        os.write(2, f"playbash-wrap: cannot exec {sys.argv[1]}: {e.strerror}\n".encode())
    os._exit(127)

done = False
def _kill(*_):
    global done
    done = True
    try:
        os.killpg(pid, signal.SIGTERM)
    except Exception:
        pass

for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGPIPE):
    signal.signal(s, _kill)

p = select.poll()
p.register(fd, select.POLLIN | select.POLLHUP | select.POLLERR)

# Relay stdin, where the runner types the --sudo password, to the PTY
# master. When stdin is /dev/null (the common non-sudo case), the first
# read returns EOF and we unregister immediately.
#
# Only while echo is off, as it is at a password prompt: output can look
# like a prompt, and with echo on the password would show in it and in the
# log. A program may turn echo off just after it prints its prompt, so an
# answer waits for that, up to ANSWER_WAIT seconds, and is then dropped.
ANSWER_WAIT = 1
answer = b""
answer_until = 0

def echo_is_off():
    try:
        return not termios.tcgetattr(fd)[3] & termios.ECHO
    except termios.error:
        return False

stdin_open = True
try:
    p.register(0, select.POLLIN | select.POLLHUP | select.POLLERR)
except Exception:
    stdin_open = False

try:
    while not done:
        try:
            events = p.poll(20 if answer else 1000)
        except InterruptedError:
            continue
        # Probe fd 1 every wake (poll timeout or PTY readable). A
        # zero-byte write raises EPIPE if the read end is closed but is
        # a no-op otherwise — gives us reliable parent-disconnect
        # detection on macOS where poll() doesn't deliver POLLHUP.
        try:
            os.write(1, b"")
        except (BrokenPipeError, OSError):
            _kill()
            break
        for efd, ev in events:
            if efd == 0 and stdin_open:
                if ev & select.POLLIN:
                    try:
                        d = os.read(0, 4096)
                    except OSError:
                        p.unregister(0)
                        stdin_open = False
                        continue
                    if not d:
                        p.unregister(0)
                        stdin_open = False
                        continue
                    answer = d.splitlines(True)[-1]  # two prompts' answers may come at once
                    answer_until = time.monotonic() + ANSWER_WAIT
                elif ev & (select.POLLHUP | select.POLLERR):
                    p.unregister(0)
                    stdin_open = False
            elif efd == fd:
                if ev & select.POLLIN:
                    try:
                        d = os.read(fd, 4096)
                    except OSError:
                        done = True
                        break
                    if not d:
                        done = True
                        break
                    try:
                        os.write(1, d)
                    except (BrokenPipeError, OSError):
                        _kill()
                        break
                elif ev & (select.POLLHUP | select.POLLERR):
                    done = True
                    break
        if answer and echo_is_off():
            try:
                os.write(fd, answer)
            except OSError:
                pass
            answer = b""
        elif answer and time.monotonic() > answer_until:
            answer = b""
finally:
    try:
        os.killpg(pid, signal.SIGTERM)
    except Exception:
        pass

# Close the PTY master BEFORE waitpid. On macOS, when the pty.fork() child
# is a session leader and its subtree includes a program that grabbed the
# controlling terminal in raw mode (e.g. `sudo` reading a password), the
# kernel cannot finish revoking the controlling terminal — and therefore
# cannot finish the child's exit — while another process still holds the
# PTY master fd open. The child stalls in `?Es` state and waitpid below
# blocks forever, holding sshd's stdin/stdout pipes half-closed and
# leaking the entire ssh channel. Closing the master here lets the
# revoke complete so the child can transition to a zombie and waitpid
# can reap it. Linux is unaffected either way (master can stay open).
# See the playbash-debugging note for the minimal repro.
try:
    os.close(fd)
except OSError:
    pass

_, st = os.waitpid(pid, 0)
# Portable exit-code extraction — works back to Python 3.3 (no
# os.waitstatus_to_exitcode which requires 3.9+).
if os.WIFEXITED(st):
    raise SystemExit(os.WEXITSTATUS(st))
elif os.WIFSIGNALED(st):
    raise SystemExit(128 + os.WTERMSIG(st))
else:
    raise SystemExit(1)
