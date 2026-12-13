// src/render.js — the live views: the rectangle for one host, the status
// board for several. They draw in place and erase themselves.

import {COLOR, LastLines, display, show, truncateToWidth} from './output.js';

// How long a host has printed nothing, once that is worth saying: it may be
// working, or wait for a server or for an answer, which the operator can tell.
const QUIET_MS = 30000;
function quiet(since) {
  const ms = Date.now() - since;
  return ms < QUIET_MS ? '' : `· quiet ${Math.floor(ms / 1000)}s`;
}

// --- Rectangle (single-host live view) ---

export class Rectangle {
  constructor(height) {
    this.height = height;
    this.lines = new LastLines(height);
    this.active = display.isTTY && height > 0;
    this.lastActivityAt = Date.now();
    this.timer = null;
  }
  start() {
    if (!this.active) return;
    show('\n'.repeat(this.height));
    this.timer = setInterval(() => quiet(this.lastActivityAt) && this.redraw(), 1000);
  }
  feed(text) {
    this.lastActivityAt = Date.now();
    this.lines.feed(text);
    this.redraw();
  }
  redraw() {
    if (!this.active) return;
    const width = display.columns || 80;
    let out = `\x1b[${this.height}A`;
    for (let i = 0; i < this.height - 1; i++) {
      const line = this.lines.committed[i] || '';
      out += '\r\x1b[2K' + truncateToWidth(line, width) + '\n';
    }
    const still = quiet(this.lastActivityAt);
    const current = truncateToWidth(this.lines.current, width - still.length);
    out += `\r\x1b[2K${current}${COLOR.orange}${still}${COLOR.reset}\n`;
    // The terminal echoes a Ctrl-C as ^C on the line under the rectangle.
    out += '\r\x1b[2K';
    show(out);
  }
  finish() {
    clearInterval(this.timer);
    if (!this.active) return;
    let out = `\x1b[${this.height}A`;
    for (let i = 0; i < this.height; i++) out += '\r\x1b[2K\n';
    out += `\x1b[${this.height}A`;
    show(out);
    // Output after a cancel, a dying child's last lines, prints plainly.
    this.active = false;
  }
}

// --- HostSlot + StatusBoard (multi-host fan-out live view) ---

// One host's slot in the StatusBoard. Each holds its own ring buffer
// (committed lines + in-progress current) so when focus shifts to it the
// rectangle can show its recent state without backfill from the log.
export class HostSlot {
  constructor(name, address, rectHeight) {
    this.name = name;
    this.address = address;
    this.state = 'pending'; // pending | running | ok | failed
    this.startedAt = 0;
    this.finishedAt = 0;
    this.lastActivityAt = 0;
    this.lines = new LastLines(rectHeight);
    this.statusWord = ''; // 'exit N', 'signal X', or offline reason
    this.label = null; // '(pushed)' when the host had no installed copy
    this.isOffline = false; // true when skipped due to preflight probe
    this.events = [];
    this.logPath = '';
    this.elapsedMs = 0;
    this.tail = []; // last few non-blank output lines (failure context)
    this.message = ''; // what a transfer says under its status line
  }

  feed(text) {
    this.lastActivityAt = Date.now();
    this.lines.feed(text);
  }
}

// StatusBoard: in-place renderer for the multi-host fan-out view.
// Layout (top-down):
//
//   running daily on N hosts
//
//   <finished hosts, descending host name>
//   <running hosts, descending host name>
//     ▶ <focused running host>
//     <focused host's rect lines>
//
// Focus is the most-recently-active running host, sticky with a 500ms
// idle threshold to avoid thrashing when two hosts produce simultaneously.
// The blank row under the header carries a transient notice (Ctrl-C).
export class StatusBoard {
  constructor(slots, {playbook, rectHeight}) {
    this.slots = slots; // input order, never reordered
    this.byName = new Map(slots.map(s => [s.name, s])); // name → slot
    this.playbook = playbook;
    this.rectHeight = rectHeight;
    this.active = display.isTTY;
    this.nameWidth = Math.max(...slots.map(s => s.name.length));
    this.headerLine = `running ${COLOR.bold}${playbook}${COLOR.reset} on ${slots.length} hosts`;
    this.focusName = null;
    this.focusHistory = [];
    this.pinUntil = 0;
    this.notice = '';
    this.noticeUntil = 0;
    // We reserve `slots.length + 1 (header) + 1 (blank) + rectHeight`
    // rows up front. Number stays fixed for the whole run; we just
    // re-render the same rows in place.
    this.totalRows = 1 + 1 + slots.length + (this.rectHeight > 0 ? 1 + this.rectHeight : 0);
    this.elapsedTimer = null;
  }

  start() {
    if (!this.active) {
      // Non-tty: just print the header once and let chunks fall on the floor.
      show(this.headerLine + '\n\n');
      return;
    }
    // Reserve total rows. Cursor ends one line below the reserved area,
    // which is our anchor.
    show('\n'.repeat(this.totalRows));
    this.draw();
    // Re-render once a second so elapsed times advance even when no
    // chunks arrive.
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
    // Sticky focus: shift only if the current focus host has been idle
    // for more than 500ms.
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
    slot.finishedAt = Date.now();
    slot.statusWord = summary.statusWord;
    slot.label = summary.label ?? null;
    if (summary.isOffline) slot.isOffline = true;
    slot.events = summary.events;
    slot.logPath = summary.logPath;
    slot.elapsedMs = summary.elapsedMs;
    slot.tail = summary.tail || [];
    slot.message = summary.message || '';
    // If focused host just finished, pass focus to whichever running
    // host has been most recently active.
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

  // Sort: finished first, then running. Within each group, descending
  // host name. The user said "descending"; alphabetically that means z→a.
  // Among finished, finished-ok and finished-failed are interleaved.
  sortedSlots() {
    const finished = this.slots
      .filter(s => s.state === 'ok' || s.state === 'failed')
      .slice()
      .sort((a, b) => b.name.localeCompare(a.name));
    const running = this.slots
      .filter(s => s.state === 'running' || s.state === 'pending')
      .slice()
      .sort((a, b) => b.name.localeCompare(a.name));
    return [...finished, ...running];
  }

  // Format one slot row (no leading spaces; aligned host name).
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

  draw() {
    if (!this.active) return;
    const sorted = this.sortedSlots();
    let out = `\x1b[${this.totalRows}A`; // up to top of reserved area
    // Header line.
    out += `\r\x1b[2K${this.headerLine}\n`;
    // Blank separator, or the notice while it lasts.
    const notice =
      Date.now() < this.noticeUntil
        ? truncateToWidth(`${COLOR.magenta}${this.notice}${COLOR.reset}`, display.columns || 80)
        : '';
    out += '\r\x1b[2K' + notice + '\n';
    // Slot rows.
    for (const slot of sorted) {
      const isFocus = slot.name === this.focusName;
      out += '\r\x1b[2K' + this.slotRow(slot, isFocus) + '\n';
    }
    // Separator + focused rectangle (1 + rectHeight rows). The focused
    // slot's ring buffer fills the area; non-focused or no-focus shows blanks.
    if (this.rectHeight > 0) {
      out +=
        '\r\x1b[2K' +
        COLOR.dim +
        '─'.repeat(Math.min(display.columns || 80, 40)) +
        COLOR.reset +
        '\n';
      const focus = this.focusName ? this.byName.get(this.focusName) : null;
      const width = (display.columns || 80) - 2; // 2-space indent
      for (let i = 0; i < this.rectHeight; i++) {
        let line = '';
        if (focus) {
          if (i < this.rectHeight - 1) {
            line = focus.lines.committed[i] || '';
          } else {
            line = focus.lines.current;
          }
        }
        out += '\r\x1b[2K  ' + truncateToWidth(line, width) + '\n';
      }
    }
    // The terminal echoes a Ctrl-C as ^C on the line under the board.
    out += '\r\x1b[2K';
    show(out);
  }

  finish() {
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
    if (!this.active) return;
    // Erase the reserved area and park the cursor at its top, so the
    // post-run summary prints exactly where the board was.
    let out = `\x1b[${this.totalRows}A`;
    for (let i = 0; i < this.totalRows; i++) out += '\r\x1b[2K\n';
    out += `\x1b[${this.totalRows}A`;
    show(out);
    // A late notice must not draw over the summary that follows.
    this.active = false;
  }
}
