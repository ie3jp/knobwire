export type LiveSeries = Map<string, { t: number[]; v: number[] }>;

/**
 * Append live points ([device µs, value]) to the per-metric buffers (seconds). A time going
 * backwards means the device rebooted and its clock restarted: then every metric is cleared
 * (metrics the new boot does not send would otherwise keep the old boot's times and hold the
 * view there) and true is returned.
 */
export function mergeSamples(buf: LiveSeries, series: Record<string, [number, number][]>): boolean {
  let rebooted = false;
  for (const [m, pts] of Object.entries(series)) {
    const b = buf.get(m);
    const first = pts[0];
    if (b && b.t.length && first && first[0] / 1e6 < b.t[b.t.length - 1]!) rebooted = true;
    for (let i = 1; i < pts.length; i++) if (pts[i]![0] < pts[i - 1]![0]) rebooted = true;
  }
  if (rebooted) {
    // the points of this message are appended below; a backwards step inside one series clears again
    for (const b of buf.values()) (b.t.length = 0), (b.v.length = 0);
  }
  for (const [m, pts] of Object.entries(series)) {
    let b = buf.get(m);
    if (!b) buf.set(m, (b = { t: [], v: [] }));
    for (const [t, v] of pts) {
      const ts = t / 1e6;
      if (b.t.length && ts < b.t[b.t.length - 1]!) (b.t.length = 0), (b.v.length = 0);
      b.t.push(ts);
      b.v.push(v);
    }
  }
  return rebooted;
}
