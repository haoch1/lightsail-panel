export function trafficRange(range, now = new Date(), utcOffsetMinutes = 0) {
  const offset = utcOffsetMinutes;
  const localNow = new Date(now.getTime() + offset * 60000);
  const end = new Date(Math.floor(now.getTime() / 300000) * 300000);
  // Calendar days include today, so every range shares the same daily buckets.
  const day =
    range === "month"
      ? 1
      : localNow.getUTCDate() - ({ "7d": 6, "30d": 29 }[range] || 0);
  const start = new Date(
    Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), day) -
      offset * 60000,
  );
  return { start, end, utcOffsetMinutes: offset };
}
export function aggregateTraffic(series, { start, end, utcOffsetMinutes = 0 }) {
  const daily = new Map();
  const totals = { inbound: null, outbound: null, combined: null };
  const samples = { inbound: 0, outbound: 0 };
  const startMs = start.getTime(),
    endMs = end.getTime();
  const offsetMs = utcOffsetMinutes * 60_000;
  ["inbound", "outbound"].forEach((field, index) => {
    const seen = new Set();
    for (const point of series[index] || []) {
      const at =
        point.timestamp instanceof Date
          ? point.timestamp.getTime()
          : new Date(point.timestamp).getTime();
      if (
        !Number.isFinite(point.sum) ||
        point.sum < 0 ||
        !Number.isFinite(at) ||
        at < startMs ||
        at >= endMs ||
        seen.has(at)
      )
        continue;
      seen.add(at);
      totals[field] = (totals[field] ?? 0) + point.sum;
      samples[field]++;
      const day = Math.floor((at + offsetMs) / 86_400_000);
      let row = daily.get(day);
      if (!row) {
        row = {
          date: new Date(day * 86_400_000).toISOString().slice(0, 10),
          inbound: null,
          outbound: null,
        };
        daily.set(day, row);
      }
      row[field] = (row[field] ?? 0) + point.sum;
    }
  });
  if (totals.inbound !== null && totals.outbound !== null)
    totals.combined = totals.inbound + totals.outbound;
  return {
    utcOffsetMinutes,
    start: start.toISOString(),
    end: end.toISOString(),
    totals,
    samples,
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    period: 300,
  };
}
