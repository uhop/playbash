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
#   2. In the parent, relays the PTY, and ends the playbook when nobody
#      reads fd 1 any more: sshd closed it (the local ssh client died, the
#      runner killed it, the network dropped), or the runner of an @self
#      run died. That must show while the playbook is silent. On Linux
#      poll() reports it at once. On macOS it doesn't, and a zero-byte
#      write raises EPIPE, so each wake tries one, at least every second.
#      On Linux that write succeeds on a pipe nobody reads.
#   3. Installs SIGTERM/SIGHUP/SIGINT/SIGPIPE handlers that killpg the
#      bash group, as a belt-and-braces second cleanup path.
#   4. Turns SIGUSR1 into a SIGINT for the playbook's process group: the
#      runner's single Ctrl-C, which ends only the running section.
#   5. Sets PAGER and GIT_PAGER to cat for the playbook, so nothing it
#      runs waits in a pager.
#   6. Gives the playbook C's locale in UTF-8.
#
# The runner stages it to ~/.cache/playbash-staging/playbash-wrap.py on
# each host and invokes it via:
#
#   ssh host -- 'PLAYBASH_REPORT=... PLAYBASH_HOST=... \
#                PLAYBASH_LIBS=~/.cache/playbash-staging COLUMNS=... LINES=... \
#                exec python3 -u ~/.cache/playbash-staging/playbash-wrap.py \
#                              ~/.local/bin/playbash-<name>'
#
# `exec` so python becomes the direct child of sshd's session shell with
# no intermediate bash -c layer that could otherwise absorb a signal.

import fcntl, locale, os, pty, select, signal, struct, sys, termios, time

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

# C's messages, so that the runner knows a prompt, and C's order, dates, and
# numbers, so that a playbook reads the same on every host, but in UTF-8,
# as the runner reads the output: in plain C, ls escapes a name such as
# résumé.txt. LC_ALL, since the Rust ls on Ubuntu ignores LC_CTYPE.
os.environ.pop("LANGUAGE", None)
os.environ["LC_ALL"] = "C.UTF-8"
try:
    locale.setlocale(locale.LC_ALL, "")
except locale.Error:
    os.environ["LC_ALL"] = "C"

pid, fd = pty.fork()
if pid == 0:
    size = [int(os.environ.get(name, 0)) for name in ("LINES", "COLUMNS")]
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("4H", *size, 0, 0))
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
if sys.platform == "linux":
    p.register(1, 0)  # POLLHUP and POLLERR come unasked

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
        if any(efd == 1 for efd, _ in events):
            _kill()
            break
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
