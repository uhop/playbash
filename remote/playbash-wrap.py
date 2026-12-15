#!/usr/bin/env python3
# playbash-wrap.py — runs a playbook on a terminal of its own, and ends it when
# nobody reads its output any more.
#
# Usage: python3 -u playbash-wrap.py <playbook-path> [args...]
#
# The runner stages it in ~/.cache/playbash-staging on each host and starts it
# there over ssh; an @self run starts it here, through sh. It relays the
# playbook's output to its stdout, and from its stdin only what answers sudo or
# doas. A signal ends the playbook with everything it started;
# SIGUSR1, the runner's single Ctrl-C, interrupts only its running section.

import fcntl, locale, os, pty, select, signal, struct, subprocess, sys, termios, time

if len(sys.argv) < 2:
    sys.stderr.write("usage: playbash-wrap.py <playbook> [args...]\n")
    sys.exit(2)

# The runner pushes a playbook that a host lacks. Said before the fork, so it
# can't be taken for a playbook's own exit status 127.
target = sys.argv[1]
if "/" in target and not os.access(target, os.X_OK):
    os.write(1, b"__playbash_wrap_noexec\n")
    sys.exit(127)

# Our PID goes first, for the runner to signal us over an ssh channel of its own:
# under ControlMaster, sshd doesn't notice that its client has died. SIGUSR1 has
# its handler by then, since by default it would end us.
pid = 0
def _interrupt(*_):
    if pid:
        try:
            os.killpg(pid, signal.SIGINT)
        except Exception:
            pass

signal.signal(signal.SIGUSR1, _interrupt)

try:
    os.write(1, b"__playbash_wrap_pid %d\n" % os.getpid())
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
    # A pager would wait for a key no one sends; GIT_PAGER beats core.pager.
    os.environ["PAGER"] = "cat"
    os.environ["GIT_PAGER"] = "cat"
    try:
        os.execvp(sys.argv[1], sys.argv[1:])
    except OSError as e:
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

# Nobody reads fd 1 once the ssh client, or an @self run's runner, has died, and
# that has to show while the playbook is silent. Linux's poll() reports it. On
# macOS it doesn't, and a zero-byte write fails, so each wake tries one; on Linux
# such a write succeeds on a pipe nobody reads.
p = select.poll()
p.register(fd, select.POLLIN | select.POLLHUP | select.POLLERR)
if sys.platform == "linux":
    p.register(1, 0)  # POLLHUP and POLLERR come unasked

# The --sudo password comes on stdin, and goes on only while sudo or doas waits
# for it: output can look like a prompt, and other programs ask for passwords of
# their own. A program may turn echo off just after it prompts, so an answer
# waits up to ANSWER_WAIT seconds.
ANSWER_WAIT = 1
ASKERS = {"sudo", "sudo-rs", "sudo.ws", "doas"}
answer = b""
answer_until = 0
line_open = False  # as a prompt leaves its line

def echo_is_off():
    try:
        return not termios.tcgetattr(fd)[3] & termios.ECHO
    except termios.error:
        return False

# One of them on this terminal has no child while it asks. Once it runs a
# command, it can keep echo off here for the command's own terminal.
def sudo_asks():
    try:
        listed = subprocess.run(
            ["ps", "-A", "-o", "pid=,ppid=,tty=,comm="],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=dict(os.environ, COLUMNS="999"),  # a Mac cuts a long path to fit
            timeout=5,
        ).stdout.decode(errors="replace")
    except (OSError, subprocess.SubprocessError):
        return False
    rows = [row for row in (line.split(None, 3) for line in listed.splitlines()) if len(row) == 4]
    here = {tty for number, _, tty, _ in rows if number == str(pid)}
    parents = {parent for _, parent, _, _ in rows}
    return any(
        tty in here and number not in parents and os.path.basename(name) in ASKERS
        for number, _, tty, name in rows
    )

stdin_open = True
try:
    p.register(0, select.POLLIN | select.POLLHUP | select.POLLERR)
except Exception:
    stdin_open = False

try:
    while not done:
        try:
            events = p.poll(50 if answer else 1000)
        except InterruptedError:
            continue
        if any(efd == 1 for efd, _ in events):
            _kill()
            break
        try:
            os.write(1, b"")
        except OSError:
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
                    line_open = not d.endswith(b"\n")
                    try:
                        os.write(1, d)
                    except OSError:
                        _kill()
                        break
                elif ev & (select.POLLHUP | select.POLLERR):
                    done = True
                    break
        if answer and echo_is_off() and sudo_asks():
            try:
                os.write(fd, answer)
            except OSError:
                pass
            answer = b""
        elif answer and time.monotonic() > answer_until:
            answer = b""
            if line_open and echo_is_off():
                # Another program asks: the runner stops the host on this mark.
                try:
                    os.write(1, b"\x1b]7273;prompt\x07")
                except OSError:
                    _kill()
finally:
    try:
        os.killpg(pid, signal.SIGTERM)
    except Exception:
        pass

# Before waitpid: on macOS the kernel can't finish the exit of a session leader
# whose tree read a password from the terminal while the PTY's master is open,
# and waitpid would wait for ever.
try:
    os.close(fd)
except OSError:
    pass

_, st = os.waitpid(pid, 0)
# os.waitstatus_to_exitcode needs Python 3.9.
if os.WIFEXITED(st):
    raise SystemExit(os.WEXITSTATUS(st))
elif os.WIFSIGNALED(st):
    raise SystemExit(128 + os.WTERMSIG(st))
else:
    raise SystemExit(1)
