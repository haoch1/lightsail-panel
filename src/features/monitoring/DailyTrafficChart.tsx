import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { TrafficData } from "../../../shared/types";
import { bytes } from "../../components/ui";
import { dailyTrafficChart } from "../../lib/daily-traffic";
import { chartTooltipPosition } from "../../lib/chart-tooltip";
import { ChartSkeleton, LoadingRegion } from "../../components/ui/Skeleton";

const amount = (value: number | null) =>
  value === null ? "暂无数据" : bytes(value);

export default function DailyTrafficChart({
  daily,
  loading,
}: {
  daily: TrafficData["daily"];
  loading: boolean;
}) {
  const bars = useMemo(() => dailyTrafficChart(daily), [daily]);
  const barByDate = useMemo(
    () => new Map(bars.map((day) => [day.date, day])),
    [bars],
  );
  const [selected, setSelected] = useState<string | null>(null);
  const chartRef = useRef<HTMLElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const pendingPointer = useRef<{ date: string; x: number; y: number } | null>(
    null,
  );
  const rafRef = useRef<number | null>(null);
  const [position, setPosition] = useState({ left: 8, top: 8 });

  const cancelPendingMove = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    pendingPointer.current = null;
  }, []);

  const hide = useCallback(() => {
    cancelPendingMove();
    setSelected(null);
  }, [cancelPendingMove]);

  useEffect(() => {
    window.addEventListener("resize", hide);
    return () => {
      cancelPendingMove();
      window.removeEventListener("resize", hide);
    };
  }, [hide, cancelPendingMove]);

  const select = useCallback((date: string, x: number, y: number) => {
    const chart = chartRef.current;
    if (!chart) return;
    setSelected(date);
    setPosition(
      chartTooltipPosition(
        { x, y },
        chart.getBoundingClientRect(),
        {
          width: tooltipRef.current?.offsetWidth ?? 190,
          height: tooltipRef.current?.offsetHeight ?? 124,
        },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }, []);

  const scheduleSelect = useCallback(
    (date: string, x: number, y: number) => {
      pendingPointer.current = { date, x, y };
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const next = pendingPointer.current;
        pendingPointer.current = null;
        if (next) select(next.date, next.x, next.y);
      });
    },
    [select],
  );

  const active = selected ? barByDate.get(selected) : undefined;

  return (
    <section
      ref={chartRef}
      className="daily-chart"
      aria-label="每日流量图表"
      onPointerLeave={(event) => {
        if (
          !event.currentTarget.contains(document.activeElement) ||
          !document.activeElement?.matches(":focus-visible")
        )
          hide();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) hide();
      }}
    >
      <div className="daily-chart-heading">
        <h2 title="入站与出站合计">每日流量</h2>
      </div>
      {bars.length ? (
        <div
          className="daily-chart-scroll"
          onScroll={(event) => {
            const focused =
              event.currentTarget.querySelector<HTMLButtonElement>(
                ".daily-bar:focus-visible",
              );
            if (!focused?.dataset.date) {
              hide();
              return;
            }
            const rect = focused.getBoundingClientRect();
            select(
              focused.dataset.date,
              rect.left + rect.width / 2,
              rect.top + rect.height / 2,
            );
          }}
        >
          <div
            className="daily-bars"
            style={{ "--days": bars.length } as CSSProperties}
          >
            {bars.map((day, index) => (
              <button
                key={day.date}
                type="button"
                className="daily-bar"
                aria-label={`${day.date}，入站 ${amount(day.inbound)}，出站 ${amount(day.outbound)}，合计 ${amount(day.total)}`}
                tabIndex={
                  day.date === (active?.date ?? bars[bars.length - 1].date)
                    ? 0
                    : -1
                }
                data-active={active?.date === day.date || undefined}
                data-date={day.date}
                data-missing={day.total === null || undefined}
                onPointerMove={(event) => {
                  if (event.pointerType !== "touch")
                    scheduleSelect(day.date, event.clientX, event.clientY);
                }}
                onFocus={(event) => {
                  cancelPendingMove();
                  const rect = event.currentTarget.getBoundingClientRect();
                  select(
                    day.date,
                    rect.left + rect.width / 2,
                    rect.top + rect.height / 2,
                  );
                }}
                onClick={(event) => {
                  cancelPendingMove();
                  const rect = event.currentTarget.getBoundingClientRect();
                  select(
                    day.date,
                    event.detail ? event.clientX : rect.left + rect.width / 2,
                    event.detail ? event.clientY : rect.top + rect.height / 2,
                  );
                }}
                onKeyDown={(event) => {
                  const next =
                    event.key === "ArrowLeft"
                      ? index - 1
                      : event.key === "ArrowRight"
                        ? index + 1
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? bars.length - 1
                            : null;
                  if (event.key === "Escape") hide();
                  if (next === null) return;
                  event.preventDefault();
                  const target = Math.max(0, Math.min(bars.length - 1, next));
                  event.currentTarget.parentElement
                    ?.querySelectorAll<HTMLButtonElement>("button")
                    [target]?.focus();
                }}
              >
                <span className="daily-bar-track" aria-hidden="true">
                  <span
                    className="daily-bar-fill"
                    style={{ height: `${day.percent}%` }}
                  />
                  {day.total === null && (
                    <span className="daily-bar-missing">—</span>
                  )}
                </span>
                <span className="daily-bar-date" aria-hidden="true">
                  {day.date.slice(5)}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : loading ? (
        <LoadingRegion label="正在读取流量">
          <ChartSkeleton />
        </LoadingRegion>
      ) : (
        <div className="daily-chart-empty" role="status">
          暂无流量数据
        </div>
      )}
      <div
        ref={tooltipRef}
        className="daily-chart-tooltip"
        style={{
          ...(active ? position : { left: 8, top: 8 }),
          visibility: active ? "visible" : "hidden",
        }}
        aria-hidden="true"
      >
        <strong>{active?.date ?? "\u00a0"}</strong>
        <dl>
          <div>
            <dt>入站</dt>
            <dd>{amount(active?.inbound ?? null)}</dd>
          </div>
          <div>
            <dt>出站</dt>
            <dd>{amount(active?.outbound ?? null)}</dd>
          </div>
          <div>
            <dt>合计</dt>
            <dd>{amount(active?.total ?? null)}</dd>
          </div>
        </dl>
      </div>
    </section>
  );
}
