// src/shell-escape.js — quoting for a host's command line, where an operator's
// path can hold spaces, quotes, or anything else a shell would act on.

export function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// A leading `~/` or `~user/` stays bare: a shell expands it only unquoted, and
// the home it names is the host's.
export function shellQuotePath(p) {
  const tildeMatch = /^(~[^/]*\/)/.exec(p);
  if (tildeMatch) {
    const prefix = tildeMatch[1];
    return prefix + shellQuote(p.slice(prefix.length));
  }
  if (p === '~' || /^~[^/]+$/.test(p)) return p;
  return shellQuote(p);
}
