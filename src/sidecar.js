// src/sidecar.js — the events playbooks report: parsing their JSON lines, the
// summary of each host, the lines several hosts share, and --report's text.

import {COLOR, plainText, show} from './output.js';

const LEVELS = new Set(['action', 'warn', 'error', 'info']);

// A host's event, its text made safe for a terminal, or null for anything else.
function eventOf(value) {
  if (!LEVELS.has(value?.level) || typeof value.msg !== 'string') return null;
  const event = {level: value.level};
  for (const key of ['msg', 'kind', 'target', 'step']) {
    if (typeof value[key] === 'string') event[key] = safe(value[key]);
  }
  return event;
}

const safe = text => plainText(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');

export function parseSidecar(text, hostName) {
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event = null;
    try {
      event = eventOf(JSON.parse(line));
    } catch {}
    if (event) events.push(event);
    else
      process.stderr.write(
        `playbash: ignoring malformed sidecar line (${hostName}): ${safe(line)}\n`
      );
  }
  return events;
}

const isFailedSection = ev => ev.level === 'warn' && ev.kind === 'section';
const isFailureList = ev => ev.level === 'error' && ev.kind === 'summary';

// A script's list of its failed sections repeats their own events, and the
// section the script ran in failed only because of them.
// `lastLines` maps a section's name to the last lines it printed. `explained`:
// the playbook got to its own list, and a section in it shows why.
export function eachFailureOnce(events, lastLines) {
  const told = new Set(events.filter(isFailureList).map(ev => ev.target));
  const rest = events.filter(
    ev => !isFailureList(ev) && !(isFailedSection(ev) && told.has(ev.target))
  );
  for (const ev of rest) {
    if (isFailedSection(ev)) ev.lines = lastLines.get(ev.target);
  }
  return {events: rest, explained: told.has(undefined) && rest.some(ev => ev.lines?.length > 0)};
}

// Whole on most lines: a reason often stands at the end, as after a long URL.
const LINE_MAX = 500;
const shorten = line => (line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1)}…` : line);

const keyOf = (...parts) => parts.map(part => part ?? '').join('\t');
const dot = () => `${COLOR.dim}·${COLOR.reset}`;
const bracketed = target => (target ? ` ${COLOR.dim}[${target}]${COLOR.reset}` : '');
const about = target => (target ? `${target} ${dot()} ` : '');

// One host's events, the most actionable first; info only when verbose. Two
// scripts of one run can report the same event, which shows once.
export function renderSummary(events, {verbose}) {
  const unique = new Map();
  for (const ev of events) unique.set(keyOf(ev.level, ev.kind, ev.target, ev.msg), ev);
  const of = level => [...unique.values()].filter(ev => ev.level === level);

  for (const ev of of('action')) {
    const kind = ev.kind || 'unknown';
    show(`  ${COLOR.magenta}⏵${COLOR.reset} ${kind}${bracketed(ev.target)} ${dot()} ${ev.msg}\n`);
  }
  for (const ev of of('warn')) {
    show(`  ${COLOR.orange}⚠${COLOR.reset} ${about(ev.target)}${ev.msg}\n`);
    for (const line of ev.lines ?? []) {
      show(`${COLOR.dim}    … ${shorten(safe(line))}${COLOR.reset}\n`);
    }
  }
  for (const ev of of('error')) {
    show(`  ${COLOR.red}✖${COLOR.reset} ${about(ev.target)}${ev.msg}\n`);
  }
  if (!verbose) return;
  for (const ev of of('info')) {
    const step = ev.step ? `${COLOR.dim}[${ev.step}]${COLOR.reset} ` : '';
    show(`  ${dot()} ${step}${about(ev.target)}${ev.msg}\n`);
  }
}

// The events two or more hosts share: an action by its kind and target,
// whatever its reason, and a warning by its target and text. Each host counts
// once. Returns [{level, kind, target, msg, hosts}].
export function aggregateEvents(slots) {
  const groups = new Map();
  for (const {name, events} of slots) {
    for (const ev of events) {
      if (ev.level !== 'warn' && ev.level !== 'action') continue;
      const key = keyOf(ev.level, ev.target, ev.level === 'action' ? ev.kind : ev.msg);
      let group = groups.get(key);
      if (!group) groups.set(key, (group = {...ev, hosts: new Set()}));
      group.hosts.add(name);
    }
  }
  return [...groups.values()]
    .filter(group => group.hosts.size >= 2)
    .map(group => ({...group, hosts: [...group.hosts]}));
}

export function renderAggregated(aggregated) {
  if (aggregated.length === 0) return;
  show('\n');
  for (const {level, kind, target, msg, hosts} of aggregated) {
    const where = `${hosts.length} hosts: ${COLOR.dim}${hosts.join(', ')}${COLOR.reset}`;
    if (level === 'action') {
      show(
        `${COLOR.magenta}⏵${COLOR.reset} ${kind || 'unknown'}${bracketed(target)} ${dot()} ${where}\n`
      );
    } else {
      show(`${COLOR.orange}⚠${COLOR.reset} ${about(target)}${msg} ${dot()} ${where}\n`);
    }
  }
}

// --- Plain-text report for --report flag ---
//
// Produces a plain-text (no ANSI) summary of actionable events suitable
// for piping to sendmail or other notification channels. Returns an empty
// string when there is nothing to report (clean run, no actionable events).

function actionableEvents(events) {
  return events.filter(ev => ev.level === 'action' || ev.level === 'error' || isFailedSection(ev));
}

// Format a single host's actionable events as plain-text lines.
function formatHostEvents(events) {
  return events.map(ev => {
    const kind = ev.level === 'error' ? 'error' : ev.kind || 'unknown';
    const target = ev.target ? ` [${ev.target}]` : '';
    return `  ${kind}${target} - ${ev.msg}`;
  });
}

// Single-host plain-text report.
export function formatPlainReport({
  hostName,
  playbook,
  ok,
  statusWord,
  events,
  logPath,
  elapsedMs
}) {
  const notable = actionableEvents(events);
  if (notable.length === 0 && ok) return '';

  const lines = [];
  const elapsed = (elapsedMs / 1000).toFixed(1);
  const status = ok ? 'ok' : statusWord;
  lines.push(`${playbook} - ${hostName} - ${status} (${elapsed}s)`);
  lines.push('');

  const eventLines = formatHostEvents(notable);
  if (eventLines.length > 0) lines.push(...eventLines);

  if (!ok && logPath) {
    lines.push(`  log: ${logPath}`);
  }

  lines.push('');
  return lines.join('\n');
}

// Fan-out plain-text report.
export function formatPlainFanoutReport(slots, {playbook}) {
  const ts = new Date().toISOString().replace(/T/, ' ').replace(/\..+/, '');

  // Collect hosts that have actionable events or failed.
  const reportable = [];
  for (const slot of slots) {
    if (slot.isOffline || slot.statusWord === 'skipped') continue;
    const notable = actionableEvents(slot.events || []);
    if (notable.length > 0 || slot.state !== 'ok') {
      reportable.push({slot, notable});
    }
  }

  if (reportable.length === 0) return '';

  const okCount = slots.filter(s => s.state === 'ok').length;
  const failCount = slots.filter(
    s => s.state !== 'ok' && !s.isOffline && s.statusWord !== 'skipped'
  ).length;

  const lines = [];
  const counts = [];
  if (okCount > 0) counts.push(`${okCount} ok`);
  if (failCount > 0) counts.push(`${failCount} failed`);
  lines.push(`${playbook} - ${ts} - ${counts.join(', ')}`);
  lines.push('');

  for (const {slot, notable} of reportable) {
    const elapsed = (slot.elapsedMs / 1000).toFixed(1);
    const status = slot.state === 'ok' ? 'ok' : slot.statusWord;
    lines.push(`${slot.name} - ${status} (${elapsed}s)`);
    const eventLines = formatHostEvents(notable);
    if (eventLines.length > 0) lines.push(...eventLines);
    if (slot.state !== 'ok' && slot.logPath) {
      lines.push(`  log: ${slot.logPath}`);
    }
  }

  // Cross-host aggregation
  const aggregated = aggregateEvents(slots);
  if (aggregated.length > 0) {
    lines.push('');
    for (const g of aggregated) {
      const hostList = g.hosts.join(', ');
      if (g.level === 'action') {
        const kind = g.kind || 'unknown';
        const target = g.target ? ` [${g.target}]` : '';
        lines.push(`${kind}${target} - ${g.hosts.length} hosts: ${hostList}`);
      } else {
        const target = g.target ? `${g.target} - ` : '';
        lines.push(`${target}${g.msg} - ${g.hosts.length} hosts: ${hostList}`);
      }
    }
  }

  lines.push('');
  return lines.join('\n');
}
