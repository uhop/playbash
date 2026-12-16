// src/render.js — the live views: the rectangle for one host, the status
// board for several. They draw in place and erase themselves.

import {COLOR, LastLines, display, fitWidth, show} from './output.js';

// How long a host has printed nothing, once that is worth saying: it may be
// working, or wait for a server or for an answer, which the operator can tell.
const QUIET_MS = 30000;
function quiet(since) {
  const ms = Date.now() - since;
  return ms < QUIET_MS ? '' : `· quiet ${Math.floor(ms / 1000)}s`;
}

// The cursor rests on the row under a live view.
const rowsThatFit = () => Math.max(1, (display.rows || 24) - 1);

const WRAP_OFF = '\x1b[?7l';
const WRAP_ON = '\x1b[?7h';

// Rows drawn in place, above the cursor: each draw replaces the one before, so
// a row takes one line of the screen, and all of them fit on it.
class InPlace {
  constructor() {
    this.drawn = 0;
  }
  draw(allRows) {
    const rows = allRows.slice(-rowsThatFit());
    // Out of reach: what scrolled off when the terminal became shorter.
    this.drawn = Math.min(this.drawn, rowsThatFit());
    const width = display.columns || 80;
    const up = count => (count > 0 ? `\x1b[${count}A` : '');
    const extra = Math.max(0, this.drawn - rows.length);
    let out = WRAP_OFF + up(this.drawn);
    for (const row of rows) out += `\r\x1b[2K${fitWidth(row, width)}\n`;
    // Row by row: ESC[J from the top of the screen puts a copy in tmux's history.
    out += '\r\x1b[2K\n'.repeat(extra) + up(extra);
    // The terminal echoes a Ctrl-C as ^C on the line under the rows.
    show(out + '\r\x1b[2K' + WRAP_ON);
    this.drawn = rows.length;
  }
  erase() {
    this.draw([]);
  }
}

// --- Rectangle (single-host live view) ---

export class Rectangle {
  constructor(height) {
    this.height = height;
    this.lines = new LastLines(height);
    this.view = new InPlace();
    this.active = display.isTTY && height > 0;
    this.lastActivityAt = Date.now();
    this.timer = null;
  }
  start() {
    if (!this.active) return;
    this.redraw();
    this.timer = setInterval(() => quiet(this.lastActivityAt) && this.redraw(), 1000);
  }
  feed(text) {
    this.lastActivityAt = Date.now();
    this.lines.feed(text);
    this.redraw();
  }
  redraw() {
    if (!this.active) return;
    const rows = this.lines.rows(Math.min(this.height, rowsThatFit()));
    const still = quiet(this.lastActivityAt);
    const last = fitWidth(rows.pop(), (display.columns || 80) - still.length);
    this.view.draw([...rows, `${last}${COLOR.orange}${still}${COLOR.reset}`]);
  }
  finish() {
    clearInterval(this.timer);
    if (!this.active) return;
    this.view.erase();
    // Output after a cancel, a dying child's last lines, prints plainly.
    this.active = false;
  }
}

// --- HostSlot + StatusBoard (multi-host fan-out live view) ---

// Which hosts a short terminal shows first.
const STATES_TO_WATCH = ['running', 'failed', 'ok', 'pending'];

const SUMMARY_KEYS = [
  'statusWord',
  'label',
  'isOffline',
  'events',
  'logPath',
  'elapsedMs',
  'tail',
  'message'
];

// One host on the board. Each keeps its own last lines, to show when the focus
// moves to it.
export class HostSlot {
  constructor(name, rectHeight) {
    this.name = name;
    this.state = 'pending'; // pending | running | ok | failed
    this.startedAt = 0;
    this.lastActivityAt = 0;
    this.lines = new LastLines(rectHeight);
    // Set by hostFinished.
    this.statusWord = '';
    this.label = null; // '(pushed)' when the host had no copy of its own
    this.isOffline = false;
    this.events = [];
    this.logPath = '';
    this.elapsedMs = 0;
    this.tail = []; // a failed run's last lines
    this.message = ''; // what a transfer says under its status line
  }

  feed(text) {
    this.lastActivityAt = Date.now();
    this.lines.feed(text);
  }
}

// Draws in place, from the top: a header, a row for a short notice (Ctrl-C),
// the finished hosts, the others, and the focused host's last lines. On a short
// terminal the last lines give way first, down to one, then the hosts.
//
// The focus is on the running host that printed last, and stays until it has
// been quiet for 500 ms, so two busy hosts don't take it in turns.
export class StatusBoard {
  constructor(slots, {playbook, rectHeight}) {
    this.slots = slots; // input order, never reordered
    this.byName = new Map(slots.map(s => [s.name, s])); // name → slot
    this.playbook = playbook;
    this.rectHeight = rectHeight;
    this.view = new InPlace();
    this.active = display.isTTY;
    this.nameWidth = Math.max(...slots.map(s => s.name.length));
    this.headerLine = `running ${COLOR.bold}${playbook}${COLOR.reset} on ${slots.length} hosts`;
    this.focusName = null;
    this.focusHistory = [];
    this.pinUntil = 0;
    this.notice = '';
    this.noticeUntil = 0;
    this.elapsedTimer = null;
  }

  start() {
    if (!this.active) {
      show(this.headerLine + '\n\n');
      return;
    }
    this.draw();
    // The times go on while nothing arrives.
    this.elapsedTimer = setInterval(() => this.draw(), 1000);
  }

  hostStarted(name) {
    const slot = this.byName.get(name);
    slot.state = 'running';
    slot.startedAt = Date.now();
    slot.lastActivityAt = slot.startedAt;
    if (this.focusName === null) this.setFocus(name);
    if (this.active) this.draw();
  }

  hostChunk(name, chunk) {
    const slot = this.byName.get(name);
    slot.feed(chunk);
    if (this.focusName !== name && !this.focusPinned()) {
      const focus = this.byName.get(this.focusName);
      const focusIdle =
        !focus || focus.state !== 'running' || Date.now() - focus.lastActivityAt > 500;
      if (focusIdle) this.setFocus(name);
    }
    if (this.active) this.draw();
  }

  setFocus(name) {
    if (name === this.focusName) return;
    this.focusName = name;
    this.focusHistory.push({at: Date.now(), name});
    if (this.focusHistory.length > 64) this.focusHistory.shift();
  }

  // The host on screen at time `t`: a Ctrl-C targets the host shown a
  // moment before the press, since focus can move just before it lands.
  focusAt(t) {
    let name = this.focusHistory.length > 0 ? this.focusHistory[0].name : this.focusName;
    for (const entry of this.focusHistory) {
      if (entry.at > t) break;
      name = entry.name;
    }
    return name;
  }

  focusPinned() {
    return Date.now() < this.pinUntil && this.byName.get(this.focusName)?.state === 'running';
  }

  pinFocus(name, ms) {
    this.setFocus(name);
    this.pinUntil = Date.now() + ms;
    if (this.active) this.draw();
  }

  note(text, ms) {
    this.notice = text;
    this.noticeUntil = Date.now() + ms;
    if (this.active) this.draw();
  }

  hostFinished(name, summary) {
    const slot = this.byName.get(name);
    slot.state = summary.ok ? 'ok' : 'failed';
    for (const key of SUMMARY_KEYS) slot[key] = summary[key] ?? slot[key];
    if (this.focusName === name) {
      const running = this.slots.filter(s => s.state === 'running');
      if (running.length > 0) {
        running.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
        this.setFocus(running[0].name);
      } else {
        this.setFocus(null);
      }
    }
    if (this.active) this.draw();
  }

  // A row for each host, the finished ones first. Where they don't all fit, the
  // hosts to watch, the focused one above all, and a count of the rest.
  hostRows(room) {
    const isFinished = slot => slot.state === 'ok' || slot.state === 'failed';
    const sorted = [
      ...this.slots.filter(isFinished),
      ...this.slots.filter(slot => !isFinished(slot))
    ];
    const rowOf = slot => this.slotRow(slot, slot.name === this.focusName);
    if (sorted.length <= room) return sorted.map(rowOf);

    const rank = ({name, state}) => (name === this.focusName ? -1 : STATES_TO_WATCH.indexOf(state));
    const byRank = sorted.toSorted((a, b) => rank(a) - rank(b));
    const shown = new Set(byRank.slice(0, Math.max(0, room - 1)));
    const rest = sorted.filter(slot => !shown.has(slot));
    const counts = STATES_TO_WATCH.map(state => ({
      state,
      count: rest.filter(slot => slot.state === state).length
    }));
    const told = counts.filter(({count}) => count > 0).map(({count, state}) => `${count} ${state}`);
    return [
      ...sorted.filter(slot => shown.has(slot)).map(rowOf),
      `${COLOR.dim}… ${rest.length} more: ${told.join(', ')}${COLOR.reset}`
    ];
  }

  slotRow(slot, isFocus) {
    let glyph;
    if (slot.state === 'ok') {
      glyph = `${COLOR.green}✓${COLOR.reset}`;
    } else if (slot.state === 'failed') {
      glyph = `${COLOR.fail}✗${COLOR.reset}`;
    } else if (slot.state === 'pending') {
      glyph = `${COLOR.dim}·${COLOR.reset}`;
    } else if (isFocus) {
      glyph = `${COLOR.magenta}▶${COLOR.reset}`;
    } else {
      glyph = `${COLOR.dim}·${COLOR.reset}`;
    }
    const name = `${COLOR.bold}${slot.name.padEnd(this.nameWidth)}${COLOR.reset}`;
    let tail;
    if (slot.state === 'ok') {
      tail = `${COLOR.dim}in ${(slot.elapsedMs / 1000).toFixed(1)}s${COLOR.reset}`;
    } else if (slot.state === 'failed') {
      tail = `${COLOR.bold}${COLOR.red}${slot.statusWord}${COLOR.reset} ${COLOR.dim}in ${(slot.elapsedMs / 1000).toFixed(1)}s${COLOR.reset}`;
    } else if (slot.state === 'running') {
      const sec = ((Date.now() - slot.startedAt) / 1000).toFixed(0);
      const still = quiet(slot.lastActivityAt);
      tail = `${COLOR.dim}running ${sec}s${COLOR.reset}`;
      if (still) tail += ` ${COLOR.orange}${still}${COLOR.reset}`;
    } else {
      tail = `${COLOR.dim}pending${COLOR.reset}`;
    }
    return `${glyph} ${name} ${tail}`;
  }

  // The focused host's last lines, under a rule. They leave room for two rows of
  // hosts at least.
  lastLines(room) {
    if (this.rectHeight === 0 || room < 4) return [];
    const height = Math.min(this.rectHeight, Math.max(1, room - this.slots.length - 1));
    const lines = this.byName.get(this.focusName)?.lines ?? new LastLines(height);
    return [
      COLOR.dim + '─'.repeat(40) + COLOR.reset,
      ...lines.rows(height).map(line => '  ' + line)
    ];
  }

  draw() {
    if (!this.active) return;
    const notice =
      Date.now() < this.noticeUntil ? `${COLOR.magenta}${this.notice}${COLOR.reset}` : '';
    const room = rowsThatFit() - 2;
    const lastLines = this.lastLines(room);
    this.view.draw([
      this.headerLine,
      notice,
      ...this.hostRows(room - lastLines.length),
      ...lastLines
    ]);
  }

  finish() {
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
    if (!this.active) return;
    // The summary prints where the board was.
    this.view.erase();
    // A late notice must not draw over the summary that follows.
    this.active = false;
  }
}
