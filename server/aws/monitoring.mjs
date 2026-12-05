import { aggregateTraffic, trafficRange } from "../../shared/traffic.mjs";
import { mapLimit, scrubError } from "./shared.mjs";

export async function traffic(
  gateway,
  t,
  range,
  now = new Date(),
  utcOffsetMinutes = 0,
) {
  const account = gateway.store.account(t.accountId);
  const window = trafficRange(range, now, utcOffsetMinutes);
  // A UTC hour can straddle local midnight in a half/quarter-hour timezone.
  // Group history on a boundary shared by the reporting days and AWS samples.
  const start = window.start.getTime(),
    end = window.end.getTime();
  const period =
    end - start <= 86_400_000
      ? 3600
      : [3600, 1800, 900].find(
          (seconds) => (utcOffsetMinutes * 60) % seconds === 0,
        ) || 300;
  const step = period * 1000;
  const first = Math.ceil(start / step) * step;
  const last = Math.floor(end / step) * step;
  const windows = [];
  function add(from, to, period) {
    if (from < to)
      windows.push({ start: new Date(from), end: new Date(to), period });
  }
  add(start, Math.min(first, last), 300);
  for (let from = first; from < last; from += 744 * step)
    add(from, Math.min(last, from + 744 * step), period);
  add(Math.max(start, last), end, 300);
  const warnings = [];
  const series = await Promise.all(
    ["NetworkIn", "NetworkOut"].map(async (metricName) => {
      const pages = await mapLimit(windows, 3, async (w) => {
        try {
          const result = await gateway.send(
            account,
            "lightsail",
            t.region,
            "GetInstanceMetricData",
            {
              instanceName: t.id,
              metricName,
              startTime: w.start,
              endTime: w.end,
              period: w.period,
              statistics: ["Sum"],
              unit: "Bytes",
            },
          );
          return (result.metricData || []).filter((point) => {
            const at = new Date(point.timestamp);
            return at >= w.start && at < w.end;
          });
        } catch (e) {
          warnings.push(
            (metricName === "NetworkIn" ? "入站查询失败: " : "出站查询失败: ") +
              scrubError(e),
          );
          return [];
        }
      });
      return pages.flat();
    }),
  );
  return {
    ...aggregateTraffic(series, window),
    warnings,
    at: now.toISOString(),
  };
}
