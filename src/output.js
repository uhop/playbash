// src/output.js — what a run prints: where it goes, its colors, the escapes a
// host's text may keep, and its lines. The live views in render.js build on it.

// The run's display: live views, notices, the summary.
const shown = process.stderr;
export const show = text => shown.write(text);

// --- ANSI utilities ---

// Strips all CSI sequences. Matches console-toolkit's `matchCsiNoGroups`:
// ESC '[' + params (0x30-0x3F) + intermediates (0x20-0x2F) + final (0x40-0x7E).
const CSI_RE = /\x1B\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]/g;

export const stripAnsi = s => s.replace(CSI_RE, '');

export function visibleLength(s) {
  return stripAnsi(s).length;
}

// Strip escape sequences that would interfere with the rectangle's cursor
// management. Keeps SGR (color) so the rectangle is still pretty. The full
// uncut byte stream still goes to the log file unchanged.
//
// Chunk boundaries can split an escape sequence; we accept the rare case
// of a partial sequence leaking through. Tools tend to emit escape
// sequences in single writes, so this is rare in practice.
export function sanitizeForRect(input) {
  const text = typeof input === 'string' ? input : input.toString('utf8');
  return (
    text
      // OSC: ESC ] ... BEL or ESC \
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      // DCS / SOS / PM / APC: ESC [PX^_] ... ESC \
      .replace(/\x1b[PX^_][\s\S]*?\x1b\\/g, '')
      // CSI sequences whose final byte is NOT 'm' (SGR is 'm', drop the rest)
      .replace(/\x1b\[[0-9;?<>!]*[A-Za-ln-z]/g, '')
      // Two-char ESC sequences (ESC c reset, ESC =/> keypad, ESC 7/8 save/restore, etc.)
      .replace(/\x1b[=>cDEHMNOZ()78]/g, '')
  );
}

// Truncate to `width` visible columns, copying ANSI codes through
// verbatim (they take zero columns). Always closes with a reset to
// avoid bleeding colors past the rectangle edge.
export function truncateToWidth(s, width) {
  if (visibleLength(s) <= width) return s;
  let out = '';
  let visible = 0;
  let i = 0;
  while (i < s.length && visible < width) {
    if (s[i] === '\x1b' && s[i + 1] === '[') {
      let j = i + 2;
      while (j < s.length && !/[a-zA-Z]/.test(s[j])) j++;
      out += s.slice(i, j + 1);
      i = j + 1;
    } else {
      out += s[i];
      visible++;
      i++;
    }
  }
  return out + '\x1b[0m';
}

// --- Color palette ---
//
// Active only when stderr is a tty AND no NO_COLOR-style override is set.
// Falls back to empty strings otherwise so redirected, piped, or NO_COLOR
// output stays plain.
//
// The palette is chosen to be legible on both dark and light terminal
// backgrounds:
//
//   - green / red / magenta: default ANSI, work on both.
//   - orange (256-color 208) for warnings instead of yellow 33, which
//     is essentially invisible on a white background.
//   - failure glyph uses bg-color so the bg dominates either way.
//   - dim and bold are background-independent.
//
// NO_COLOR is the de facto standard (https://no-color.org); any value,
// including empty, disables colors. PLAYBASH_NO_COLOR is the local
// override for users who want colors elsewhere but not here.

const COLOR_ENABLED =
  process.stderr.isTTY && !('NO_COLOR' in process.env) && !('PLAYBASH_NO_COLOR' in process.env);

export const COLOR = COLOR_ENABLED
  ? {
      reset: '\x1b[0m',
      bold: '\x1b[1m',
      dim: '\x1b[2m',
      green: '\x1b[32m',
      red: '\x1b[31m',
      orange: '\x1b[38;5;208m',
      magenta: '\x1b[35m',
      // Failure marker: bold bright-white on red background. One glyph
      // wide so column 1 stays aligned with successful runs.
      fail: '\x1b[1;97;41m'
    }
  : Object.fromEntries(
      ['reset', 'bold', 'dim', 'green', 'red', 'orange', 'magenta', 'fail'].map(k => [k, ''])
    );

// --- Status line builder (shared between single-host and fan-out) ---

// Short error / status messages shown after a ✗ glyph on a one-line row.
// 60 chars is the widest we'll render before truncating; long stack-trace-y
// error messages get cut off with an ellipsis so the reader can see at a
// glance that the tail was elided rather than suspecting it's the whole
// message. Callers use `truncateStatus` rather than hand-rolling the slice.
export const STATUS_WORD_MAX_LEN = 60;

export function truncateStatus(text) {
  const msg = text.split(/\r?\n/, 1)[0];
  if (msg.length <= STATUS_WORD_MAX_LEN) return msg;
  return msg.slice(0, STATUS_WORD_MAX_LEN - 1) + '…';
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
    for (const ch of text) {
      if (this.pendingCR) {
        this.pendingCR = false;
        if (ch !== '\n') this.current = '';
      }
      if (ch === '\r') {
        this.pendingCR = true;
      } else if (ch === '\n') {
        this.onLine(this.current);
        this.current = '';
      } else {
        this.current += ch;
      }
    }
  }
}

// The last `height` rows of a stream: finished lines, then the current one.
export class LastLines extends Lines {
  constructor(height) {
    super(line => {
      this.committed.push(line);
      if (this.committed.length > height - 1) this.committed.shift();
    });
    this.committed = [];
  }
}
