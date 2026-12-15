// src/capabilities.js — whether a host has zstd, which decides whether
// transfers and staging compress. This side compresses with node:zlib.
//
// The answer never expires, since it rarely changes; `playbash doctor` asks
// again and records it.

import {hostCache} from './host-cache.js';
import {sshRun} from './staging.js';

const cache = hostCache('capabilities');

// The cached answer, or one probe. A host that could not be asked gets raw
// tar this time and is asked again the next.
export async function hostHasZstd(address, hostName) {
  return cache.load(hostName)?.zstd ?? (await refreshHostZstd(address, hostName)) ?? false;
}

// Asks the host and records its answer. null when it could not be asked.
export async function refreshHostZstd(address, hostName) {
  const r = await sshRun(
    address,
    'if command -v zstd >/dev/null 2>&1; then echo yes; else echo no; fi'
  );
  if (r.code !== 0) return null;
  const zstd = r.stdout.trim() === 'yes';
  cache.save(hostName, {zstd, probedAt: new Date().toISOString()});
  return zstd;
}
