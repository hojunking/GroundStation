const late = s => Math.max(3 * s.interval, 20000);

// Snapshots always carry fetched_at. A direct, in-memory observation has no cache clock.
export function view(source, now = Date.now()) {
  if (!source) return 'first';
  const fetched = Date.parse(source.fetched_at);
  if (!Number.isFinite(fetched)) {
    if (source.ok === false) return 'lost';
    return !('fetched_at' in source) && source.data != null ? 'fresh' : 'first';
  }
  const interval = source.interval;
  const hold = source.holdMs ?? Math.min(Math.max(60 * interval, 120000), 1800000);
  const age = now - fetched;
  if (age > hold) return 'lost';
  return age > late(source) ? 'old' : 'fresh';
}

export const steady = (s, now) => view(s, now) === 'fresh';
export function usable(s, now) {
  const phase = view(s, now);
  return phase === 'fresh' || phase === 'old';
}
export const lost = (s, now) => !usable(s, now);
export function failing(s, now = Date.now()) {
  if (s?.ok !== false) return false;
  const fetched = Date.parse(s.fetched_at);
  return !Number.isFinite(fetched) || now - fetched > late(s);
}
export const value = (s, now) => usable(s, now) ? s.data : undefined;
