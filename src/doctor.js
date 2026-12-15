// src/doctor.js — `playbash doctor`: what on this machine, or on a host, would
// make a run fail or go slowly, each with a hint. Exits 1 when a check fails;
// a warning is no failure.

import {existsSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

import {COLOR, finish, plainText, truncateStatus} from './output.js';
import {INVENTORY_PATH, isSelfAddress, loadInventory} from './inventory.js';
import {
  HELPER_LIB,
  PKG_LIB,
  LOCAL_DIR,
  LOCAL_DIR_REMOTE,
  LOG_DIR,
  PLAYBOOK_DIR,
  PLAYBOOK_PREFIX,
  PTY_WRAPPER
} from './paths.js';
import {humanSize, measureLogs} from './logs.js';
import {shellQuote} from './shell-escape.js';
import {sshFailure} from './ssh-errors.js';
import {run} from './subprocess.js';
import {refreshHostZstd} from './capabilities.js';
import {listPlaybooks} from './playbooks.js';

// Lists a host's local additions as `ok NAME` or `bad NAME` (does not parse).
// Through sh, so a zsh login shell's no-match error never decides it.
const LIST_LOCAL = `sh -c ${shellQuote(
  `cd ${LOCAL_DIR_REMOTE} 2>/dev/null || exit 0; for f in *.sh; do [ -f "$f" ] || continue; ` +
    `if bash -n "$f" 2>/dev/null; then echo "ok $f"; else echo "bad $f"; fi; done`
)}`;

function parseLocal(stdout) {
  const ok = [],
    bad = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(ok|bad) (.+)$/.exec(line);
    if (m) (m[1] === 'ok' ? ok : bad).push(m[2]);
  }
  return {ok, bad};
}

const SSH_CONFIG = join(homedir(), '.ssh', 'config');

function result(name, status, message, hint) {
  return {name, status, message, hint};
}

// What ssh would use for a host, as a Map of lowercased option → value.
async function sshEffectiveOptions(host) {
  const r = await run('ssh', ['-G', host], {timeoutMs: 5000});
  const map = new Map();
  if (r.code !== 0) return map;
  for (const line of r.stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const idx = t.indexOf(' ');
    if (idx < 0) continue;
    map.set(t.slice(0, idx).toLowerCase(), t.slice(idx + 1));
  }
  return map;
}

// --- environment checks ---

async function checkEnv() {
  const checks = [];

  if (existsSync(SSH_CONFIG)) {
    checks.push(result('ssh config', 'ok', `${SSH_CONFIG}`));
  } else {
    checks.push(result('ssh config', 'warn', `${SSH_CONFIG} missing`, 'create ~/.ssh/config'));
  }

  const opts = await sshEffectiveOptions('nonexistent.example.invalid');
  const cm = opts.get('controlmaster') || '';
  if (cm.toLowerCase() === 'auto') {
    checks.push(result('ControlMaster', 'ok', 'auto'));
  } else {
    checks.push(
      result(
        'ControlMaster',
        'warn',
        cm ? `set to "${cm}" (not auto)` : 'not set',
        'add `ControlMaster auto` to ~/.ssh/config Host * for warm masters'
      )
    );
  }

  const cpersist = opts.get('controlpersist') || '';
  // `ssh -G` prints 0 when it is not set.
  if (cpersist && cpersist !== '0' && cpersist !== 'no') {
    checks.push(result('ControlPersist', 'ok', cpersist));
  } else {
    checks.push(
      result('ControlPersist', 'warn', 'not set', 'add `ControlPersist 5m` to ~/.ssh/config Host *')
    );
  }

  const cpath = opts.get('controlpath') || '';
  if (cpath && cpath !== 'none') {
    checks.push(result('ControlPath', 'ok', cpath));
  } else {
    checks.push(
      result(
        'ControlPath',
        'warn',
        'not set',
        'add `ControlPath ~/.ssh/sockets/%r@%h-%p` and `mkdir ~/.ssh/sockets`'
      )
    );
  }

  // Not needed on macOS, whose keychain can hold the key.
  const sa = await run('ssh-add', ['-L'], {timeoutMs: 3000});
  if (sa.code === 0 && sa.stdout.trim()) {
    const n = sa.stdout.trim().split(/\r?\n/).length;
    checks.push(result('ssh-agent', 'ok', `${n} key${n === 1 ? '' : 's'} loaded`));
  } else if (sa.code === 1) {
    checks.push(
      result(
        'ssh-agent',
        'warn',
        'agent has no identities',
        'run `ssh-add`, with the path of a key that has a name of its own'
      )
    );
  } else {
    checks.push(
      result(
        'ssh-agent',
        'warn',
        'cannot connect to agent',
        'check `systemctl --user status ssh-agent` on Linux; macOS keychain is fine'
      )
    );
  }

  const inv = loadInventory();
  if (!inv.present) {
    checks.push(
      result(
        'inventory',
        'warn',
        `no inventory at ${INVENTORY_PATH}`,
        'copy it here from a machine that has one, with `playbash put`'
      )
    );
  } else {
    const nh = inv.hosts.size;
    const ng = inv.groups.size;
    checks.push(
      result(
        'inventory',
        'ok',
        `${nh} host${nh === 1 ? '' : 's'}, ${ng} group${ng === 1 ? '' : 's'}`
      )
    );
  }

  let playbooks = [];
  try {
    playbooks = listPlaybooks();
  } catch {}
  const own = playbooks.filter(p => !p.bundled).map(p => `${PLAYBOOK_PREFIX}${p.name}`);
  const bundled = playbooks.filter(p => p.bundled).map(p => p.name);
  const nonExec = [];
  for (const f of own) {
    try {
      const st = statSync(join(PLAYBOOK_DIR, f));
      if (!st.isFile() || (st.mode & 0o111) === 0) nonExec.push(f);
    } catch {
      nonExec.push(f);
    }
  }
  const alsoBundled = bundled.length > 0 ? `; bundled: ${bundled.join(', ')}` : '';
  if (nonExec.length > 0) {
    checks.push(
      result(
        'playbooks',
        'fail',
        `${nonExec.length} not executable: ${nonExec.join(', ')}`,
        `run \`chmod +x ${nonExec.map(f => join(PLAYBOOK_DIR, f)).join(' ')}\``
      )
    );
  } else if (own.length > 0) {
    checks.push(result('playbooks', 'ok', `${own.length} found, all executable${alsoBundled}`));
  } else if (bundled.length > 0) {
    checks.push(result('playbooks', 'ok', `none of your own${alsoBundled}`));
  } else {
    checks.push(
      result(
        'playbooks',
        'warn',
        `no playbooks under ${PLAYBOOK_DIR}/${PLAYBOOK_PREFIX}*`,
        `write one as ${PLAYBOOK_DIR}/${PLAYBOOK_PREFIX}<name>`
      )
    );
  }

  for (const [name, path] of [
    ['playbash.sh', HELPER_LIB],
    ['playbash-pkg.sh', PKG_LIB]
  ]) {
    if (existsSync(path)) {
      checks.push(result(name, 'ok', path));
    } else {
      checks.push(result(name, 'fail', `${path} missing`, 'reinstall playbash, which ships it'));
    }
  }

  const local = parseLocal((await run('sh', ['-c', LIST_LOCAL], {timeoutMs: 5000})).stdout);
  if (local.bad.length > 0) {
    checks.push(
      result(
        'local additions',
        'fail',
        `does not parse: ${local.bad.join(', ')}`,
        `check with \`bash -n ${LOCAL_DIR}/<name>.sh\`; its playbook skips it until it parses`
      )
    );
  } else {
    checks.push(result('local additions', 'ok', local.ok.join(', ') || `none (${LOCAL_DIR})`));
  }

  if (existsSync(PTY_WRAPPER)) {
    checks.push(result('PTY wrapper', 'ok', PTY_WRAPPER));
  } else {
    checks.push(
      result('PTY wrapper', 'fail', `${PTY_WRAPPER} missing`, 'reinstall playbash, which ships it')
    );
  }

  // For @self.
  const py = await run('python3', ['--version'], {timeoutMs: 3000});
  if (py.code === 0) {
    const v = (py.stdout || py.stderr).trim();
    checks.push(result('python3', 'ok', v));
  } else {
    checks.push(
      result(
        'python3',
        'fail',
        'not on PATH',
        'install python3 (`apt install python3` / `brew install python3`)'
      )
    );
  }

  const logs = measureLogs();
  if (logs.length > 0) {
    const bytes = logs.reduce((sum, {size}) => sum + size, 0);
    checks.push(
      result(
        'run logs',
        'ok',
        `${logs.length} file${logs.length === 1 ? '' : 's'}, ${humanSize(bytes)} in ${LOG_DIR}`
      )
    );
  } else {
    checks.push(result('run logs', 'ok', `empty (${LOG_DIR})`));
  }

  return {checks, inventory: inv};
}

// --- per-host checks ---

const onHost = (address, line) =>
  run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', address, '--', line], {
    timeoutMs: 8000
  });

// One call says whether ssh reaches the host and whether python3 runs there,
// which every run needs. On a Mac without the developer tools it is there and
// doesn't run.
const PROBE = `echo reached; python3 -c 'import sys; print("python3", sys.version.split()[0])'`;

async function checkHost(name, address) {
  const out = {name, address, status: 'ok', items: []};
  const isSelf = await isSelfAddress(address);
  if (isSelf) {
    out.items.push({status: 'ok', label: '(self) — skipped'});
    return out;
  }

  const start = Date.now();
  const {stdout, stderr, timedOut} = await onHost(address, PROBE);
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);

  if (/^reached\r?$/m.test(stdout)) {
    out.items.push({status: 'ok', label: `reachable in ${elapsed}s`});

    const python = /^python3 [\d.]+/m.exec(stdout);
    if (python) {
      out.items.push({status: 'ok', label: python[0]});
    } else {
      out.items.push({
        status: 'fail',
        label: 'python3: missing or not working',
        hint: `install python3 on ${name}; every run needs it`
      });
    }

    const hasZstd = await refreshHostZstd(address, name);
    if (hasZstd) {
      out.items.push({status: 'ok', label: 'zstd: present (compressed transfers)'});
    } else if (hasZstd === null) {
      out.items.push({status: 'warn', label: 'zstd: the host did not answer the check'});
    } else {
      out.items.push({
        status: 'warn',
        label: 'zstd: missing on remote',
        hint: `install zstd on ${name} to enable compressed put/get/staging (falls through to raw tar without it)`
      });
    }

    const la = await onHost(address, LIST_LOCAL);
    const local = parseLocal(la.code === 0 ? la.stdout : '');
    if (local.bad.length > 0) {
      out.items.push({
        status: 'fail',
        label: `local additions do not parse: ${local.bad.join(', ')}`,
        hint: `check with \`bash -n ${LOCAL_DIR_REMOTE}/<name>.sh\` on ${name}; its playbook skips it until it parses`
      });
    } else if (local.ok.length > 0) {
      out.items.push({status: 'ok', label: `local additions: ${local.ok.join(', ')}`});
    }
  } else {
    const {reason, hint} = sshFailure(timedOut ? 'connection timed out' : stderr);
    const said = truncateStatus(plainText(stderr).trim());
    out.items.push({status: 'fail', label: reason, hint: hint ?? said});
  }

  for (const it of out.items) {
    if (it.status === 'fail') {
      out.status = 'fail';
      break;
    }
    if (it.status === 'warn' && out.status !== 'fail') out.status = 'warn';
  }
  return out;
}

// --- renderer ---

const GLYPH = {
  ok: () => `${COLOR.green}✓${COLOR.reset}`,
  warn: () => `${COLOR.orange}⚠${COLOR.reset}`,
  fail: () => `${COLOR.fail}✗${COLOR.reset}`
};

function printHint(hint) {
  if (hint) {
    process.stdout.write(`      ${COLOR.dim}→ ${hint}${COLOR.reset}\n`);
  }
}

function renderEnv(checks) {
  process.stdout.write('environment:\n');
  const nameWidth = Math.max(...checks.map(c => c.name.length));
  for (const c of checks) {
    process.stdout.write(`  ${GLYPH[c.status]()} ${c.name.padEnd(nameWidth)}  ${c.message}\n`);
    if (c.status !== 'ok') printHint(c.hint);
  }
}

function renderHosts(hosts) {
  if (hosts.length === 0) return;
  process.stdout.write('\nhosts:\n');
  const nameWidth = Math.max(...hosts.map(h => h.name.length));
  const addrWidth = Math.max(...hosts.map(h => h.address.length));
  for (const h of hosts) {
    // The host's overall status drives the lead glyph; per-item details go
    // on the same row when there's just one item, otherwise stacked.
    const lead = GLYPH[h.status]();
    if (h.items.length === 1) {
      const it = h.items[0];
      process.stdout.write(
        `  ${lead} ${h.name.padEnd(nameWidth)}  ${h.address.padEnd(addrWidth)}  ${it.label}\n`
      );
      if (it.status !== 'ok') printHint(it.hint);
    } else {
      process.stdout.write(`  ${lead} ${h.name.padEnd(nameWidth)}  ${h.address}\n`);
      for (const it of h.items) {
        const g = GLYPH[it.status]();
        process.stdout.write(`      ${g} ${it.label}\n`);
        if (it.status !== 'ok') printHint(it.hint);
      }
    }
  }
}

function renderSummary(allChecks) {
  let ok = 0,
    warn = 0,
    fail = 0;
  for (const c of allChecks) {
    if (c.status === 'ok') ok++;
    else if (c.status === 'warn') warn++;
    else if (c.status === 'fail') fail++;
  }
  process.stdout.write(`\n${ok} ok · ${warn} warn · ${fail} fail\n`);
  return fail;
}

// --- public entry point ---

export async function runDoctor() {
  process.stdout.write(`${COLOR.bold}playbash doctor${COLOR.reset}\n\n`);

  const {checks: envChecks, inventory} = await checkEnv();
  renderEnv(envChecks);

  let hostResults = [];
  if (inventory.hosts.size > 0) {
    const hostNames = [...inventory.hosts.keys()].sort();
    hostResults = await Promise.all(
      hostNames.map(name => checkHost(name, inventory.hosts.get(name).address))
    );
    renderHosts(hostResults);
  }

  const failCount = renderSummary([...envChecks, ...hostResults]);
  await finish(failCount > 0 ? 1 : 0);
}
