// src/output.js — what a run prints: where it goes, its colors, the escapes a
// host's text may keep, and its lines. The live views in render.js build on it.

import {once} from 'node:events';
import {createReadStream} from 'node:fs';
import {StringDecoder} from 'node:string_decoder';

// A line, or an escape, past this many characters is not held any longer.
const HELD_MAX = 65536;

// --- the display ---

// Legible on a dark and on a light background: orange (208) and not yellow for
// warnings, and the failure mark as bright white on red.
const CODES = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  orange: '\x1b[38;5;208m',
  magenta: '\x1b[35m',
  fail: '\x1b[1;97;41m'
};
export const COLOR = {};

// Where a run shows itself: stdout, or stderr while --report has stdout to
// itself. Colors follow it. NO_COLOR with any value turns them off
// (https://no-color.org), and PLAYBASH_NO_COLOR for playbash alone.
export let display;
let colored;
export function showOn(stream) {
  display = stream;
  colored = stream.isTTY && !('NO_COLOR' in process.env) && !('PLAYBASH_NO_COLOR' in process.env);
  for (const [name, code] of Object.entries(CODES)) COLOR[name] = colored ? code : '';
}
showOn(process.stdout);

// A reader that quits, as `head` does, stops nothing but the printing.
const left = new Set();
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', err => {
    if (err.code !== 'EPIPE') throw err;
    left.add(stream);
  });
}

// Print on the display. Returns a promise while its reader is behind, which
// resolves when there is room again or the reader has quit.
let behind = null;
const caughtUp = () => (behind = null);
export function show(text) {
  if (left.has(display) || display.write(text)) return null;
  behind ??= once(display, 'drain').then(caughtUp, caughtUp);
  return behind;
}

// Exit once everything printed has left: process.exit drops what a pipe has
// not taken yet.
export async function finish(code) {
  process.exitCode = code;
  await Promise.all(
    [process.stdout, process.stderr].map(
      stream => new Promise(resolve => stream.write('', () => resolve()))
    )
  );
  process.exit(code);
}

// --- escapes ---

// ECMA-48: CSI; OSC up to BEL or ST; DCS, SOS, PM, and APC up to ST; the rest.
const ESCAPE_RE =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[ -/]+[0-~]|(?![PX[\]^_])[0-~])/g;
// One that the text ends inside of.
const PARTIAL_RE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?|[PX^_][^\x1b]*\x1b?|[ -/]*)$/;
const COLOR_RE = /^\x1b\[[0-9;:]*m$/;
// What `_playbash_mark` in playbash.sh prints.
const MARK_RE = /\x1b\]7273;([^\x07\x1b]*)\x07/;
// An ESC that starts nothing, and the one-character forms of the above.
const STRAY_RE = /\x1b(?!\[[0-9;:]*m)|[\x80-\x9f]/g;

export const stripAnsi = s => s.replace(ESCAPE_RE, '');

// Turns a host's bytes into text that can't drive the operator's terminal:
// colors stay, where the display has them, and every other escape goes. A
// character or an escape split between two chunks is held until it is whole.
export class Cleaner {
  constructor(keepColors = colored) {
    this.keepColors = keepColors;
    this.decoder = new StringDecoder('utf8');
    this.held = '';
  }
  feed(chunk) {
    return this.clean(this.whole(chunk));
  }
  // The same text, cut where the helper marked a section: text at the even
  // indexes, what each mark says at the odd ones.
  parts(chunk) {
    return this.whole(chunk)
      .split(MARK_RE)
      .map((part, i) => (i % 2 ? part : this.clean(part)));
  }
  whole(chunk) {
    let text = this.held + this.decoder.write(chunk);
    const at = text.search(PARTIAL_RE);
    this.held = at < 0 ? '' : text.slice(at);
    if (at >= 0) text = text.slice(0, at);
    // Still inside it, so its opening is enough to drop the rest.
    if (this.held.length > HELD_MAX) this.held = this.held.slice(0, 2);
    return text;
  }
  clean(text) {
    return text
      .replace(ESCAPE_RE, escape => (this.keepColors && COLOR_RE.test(escape) ? escape : ''))
      .replace(STRAY_RE, '');
  }
}

export const plainText = text => new Cleaner(false).feed(Buffer.from(text));

// A color, or a character that stays in its row: no bell, no line or form feed.
const PIECE_RE = /(\x1b\[[0-9;:]*m)|[^\x00-\x07\x0a-\x1f\x7f]/gu;
const NO_WIDTH_RE = /[\p{Mn}\p{Me}\p{Cf}]/u;
// East Asian text and emoji. Terminals disagree on some characters, so the live
// views turn wrapping off as well.
const WIDE_RE =
  /[\p{Emoji_Presentation}\u{1100}-\u{115f}\u{2e80}-\u{303e}\u{3041}-\u{a4cf}\u{a960}-\u{a97c}\u{ac00}-\u{d7a3}\u{f900}-\u{faff}\u{fe10}-\u{fe6b}\u{ff01}-\u{ff60}\u{ffe0}-\u{ffe6}\u{20000}-\u{3fffd}]/u;

// How many columns a character moves the cursor, from `column`.
function advance(char, column) {
  if (char === '\t') return 8 - (column % 8);
  if (char === '\b') return column > 0 ? -1 : 0;
  if (NO_WIDTH_RE.test(char)) return 0;
  return WIDE_RE.test(char) ? 2 : 1;
}

// What fits of a line in `width` columns. Colors stay, and end with the line.
export function fitWidth(line, width) {
  let out = '';
  let column = 0;
  for (const [piece, color] of line.matchAll(PIECE_RE)) {
    if (!color) column += advance(piece, column);
    if (column > width) break;
    out += piece;
  }
  return out.includes('\x1b') ? `${out}\x1b[0m` : out;
}

// --- status line ---

// An error's first line, short enough for a host's row.
const STATUS_MAX = 60;
export function truncateStatus(text) {
  const msg = text.split(/\r?\n/, 1)[0];
  return msg.length > STATUS_MAX ? msg.slice(0, STATUS_MAX - 1) + '…' : msg;
}

export function buildStatusLine({ok, hostName, playbook, label, status, elapsed}) {
  const glyph = ok ? `${COLOR.green}✓${COLOR.reset}` : `${COLOR.fail}✗${COLOR.reset}`;
  const host = `${COLOR.bold}${hostName}${COLOR.reset}`;
  const tail = ok
    ? `${COLOR.dim}in ${elapsed}s${COLOR.reset}`
    : `${COLOR.bold}${COLOR.red}${status}${COLOR.reset} ${COLOR.dim}in ${elapsed}s${COLOR.reset}`;
  const localTag = label ? ` ${COLOR.dim}${label}${COLOR.reset}` : '';
  return `${glyph} ${host} ${playbook} ${tail}${localTag}`;
}

// --- lines ---

// Cuts a stream into lines. CRLF is one line ending; a lone CR starts the
// line over, as a progress bar does, also when the CR and the next character
// arrive in different chunks.
export class Lines {
  constructor(onLine) {
    this.onLine = onLine;
    this.current = '';
    this.pendingCR = false;
  }
  feed(text) {
    for (const [part] of text.matchAll(/[^\r\n]+|[\r\n]/g)) {
      if (part === '\r') {
        this.pendingCR = true;
        continue;
      }
      if (this.pendingCR) {
        this.pendingCR = false;
        if (part !== '\n') this.current = '';
      }
      if (part !== '\n') this.current += part;
      if (part === '\n' || this.current.length >= HELD_MAX) this.end();
    }
  }
  end() {
    this.onLine(this.current);
    this.current = '';
  }
}

const isBlank = line => !stripAnsi(line).trim();

// The last `height` rows of a stream: finished lines, then the current one.
// Blank lines in a row count as one: `docker compose pull` prints rows of them
// to draw over, with the cursor moves that the cleaner drops.
export class LastLines extends Lines {
  constructor(height) {
    super(line => {
      if (isBlank(line) && isBlank(this.committed.at(-1) ?? '')) return;
      this.committed.push(line);
      // Two at least: one of them says something.
      if (this.committed.length > Math.max(2, height - 1)) this.committed.shift();
    });
    this.committed = [];
  }
  // In one row, the last line that says something.
  rows(height) {
    if (height === 1) {
      return [[...this.committed, this.current].findLast(line => !isBlank(line)) ?? ''];
    }
    const finished = this.committed.slice(1 - height);
    const below = Array(height - 1 - finished.length).fill('');
    return [...finished, ...below, this.current];
  }
}

// Text for a file or a pipe: whole lines, each as it finally stood. CRLF is
// one ending, and what a lone CR overwrote is gone. A line past HELD_MAX goes
// out in parts. `feed` and `end` return what is ready.
class FinalLines {
  constructor(indent = '') {
    this.indent = indent;
    this.held = '';
    this.inLine = false;
  }
  feed(text) {
    this.held += text.replace(/\r+/g, '\r');
    let end = this.held.lastIndexOf('\n') + 1;
    if (this.held.length - end > HELD_MAX) end = this.held.search(/\r*$/);
    const ready = this.held.slice(0, end);
    this.held = this.held.slice(end);
    return ready && this.settle(ready);
  }
  end() {
    const rest = this.held;
    this.held = '';
    if (rest) return this.settle(`${rest}\n`);
    return this.inLine ? '\n' : '';
  }
  settle(text) {
    const lines = text.split(/\r*\n/).map(line => line.slice(line.lastIndexOf('\r') + 1));
    const out = lines
      .map((line, i) => (line && (i > 0 || !this.inLine) ? this.indent + line : line))
      .join('\n');
    this.inLine = lines.at(-1) !== '';
    return out;
  }
}

// Shows a stream of cleaned text as it comes: as it is on a terminal, by final
// lines elsewhere.
export class Outlet {
  constructor() {
    this.lines = display.isTTY ? null : new FinalLines();
  }
  feed(text) {
    const ready = this.lines ? this.lines.feed(text) : text;
    return ready && show(ready);
  }
  end() {
    const rest = this.lines?.end();
    if (rest) show(rest);
  }
}

// Show a run's log, by final lines, each after `indent`.
export async function showLog(path, indent) {
  const cleaner = new Cleaner();
  const lines = new FinalLines(indent);
  for await (const chunk of createReadStream(path)) {
    if (left.has(display)) return;
    const ready = lines.feed(cleaner.feed(chunk));
    if (ready) await show(ready);
  }
  await show(lines.end());
}
