// src/capabilities.js — remote host capability detection + cache.
//
// The one capability is whether the host has zstd, which decides whether
// transfers and staging compress.
//
// The local side compresses with Node's built-in zstd (`node:zlib`, Node
// 22.15+, the package's floor in `engines`), so only the remote side is
// probed and cached; a host without the `zstd` binary gets raw tar.
//
// Cache layout: one JSON file per host under ~/.cache/playbash/capabilities/
// <hostName>.json. Shape:
//
//   { "zstd": true, "probedAt": "2026-04-24T17:14:02Z" }
//
// Invalidation policy: never-expire. zstd presence on a host is stable
// across days/weeks. If the operator installs zstd on a host that previously
// lacked it, `playbash doctor` re-probes and overwrites the cache.
// Alternatively: `rm ~/.cache/playbash/capabilities/<host>.json`.

import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

import {sshRun} from './staging.js';

const CACHE_DIR = join(homedir(), '.cache', 'playbash', 'capabilities');

// --- remote probe + cache ---

function cachePath(hostName) {
  return join(CACHE_DIR, `${hostName}.json`);
}

function loadCache(hostName) {
  try {
    return JSON.parse(readFileSync(cachePath(hostName), 'utf8'));
  } catch {
    return null;
  }
}

function saveCache(hostName, entry) {
  mkdirSync(CACHE_DIR, {recursive: true});
  writeFileSync(cachePath(hostName), JSON.stringify(entry) + '\n');
}

// One ssh round trip. null when the host could not be asked.
async function probeRemoteZstd(address) {
  const r = await sshRun(
    address,
    'if command -v zstd >/dev/null 2>&1; then echo yes; else echo no; fi'
  );
  return r.code === 0 ? r.stdout.trim() === 'yes' : null;
}

// The cached answer, or one probe. A host that could not be asked gets raw
// tar this time and is asked again the next.
export async function hostHasZstd(address, hostName) {
  return loadCache(hostName)?.zstd ?? (await refreshHostZstd(address, hostName)) ?? false;
}

// Probe whatever the cache says, and record the answer, when there is one.
export async function refreshHostZstd(address, hostName) {
  const zstd = await probeRemoteZstd(address);
  if (zstd !== null) saveCache(hostName, {zstd, probedAt: new Date().toISOString()});
  return zstd;
}
