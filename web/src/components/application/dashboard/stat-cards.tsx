import { useState, type PointerEvent } from "react";
import { Chip } from "@/components/base/badges/chip";
import { cx } from "@/utils/cx";

export type Stat = {
  label: string;
  value: string;
  delta: string;
  deltaColor: "lime" | "rose" | "neutral";
  caption?: string;
  hint?: string;
  series?: number[];
  seriesLabels?: string[];
  format?: (value: number) => string;
};

const formatGrouped = (value: number) => value.toLocaleString("en-US");

/** One bar per calendar day, including zero-usage days, without measuring the container. */
function SparkBars({
  series,
  active,
  onActiveChange,
}: {
  series: number[];
  active: number | null;
  onActiveChange: (index: number | null) => void;
}) {
  const high = Math.max(...series, 0);

  const follow = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = box.width > 0 ? (event.clientX - box.left) / box.width : 0;
    const place = Math.min(series.length - 1, Math.max(0, Math.round(share * (series.length - 1))));
    onActiveChange(place);
  };

  return (
    <div
      aria-hidden
      dir="ltr"
      className="mt-auto grid w-full items-end gap-0.5 text-accent-500"
      style={{ height: "var(--stat-chart-height, 28px)", gridTemplateColumns: `repeat(${series.length}, minmax(0, 1fr))` }}
      onPointerEnter={follow}
      onPointerMove={follow}
      onPointerLeave={() => onActiveChange(null)}
      onPointerCancel={() => onActiveChange(null)}
    >
      {series
        .map((value, index) => (
          <span key={index} className="flex min-w-0 items-end justify-center" style={{ height: "100%" }}>
            <span
              className={cx(
                "w-full max-w-1 rounded-full bg-current transition-opacity duration-150 ease-out",
                active !== null && active !== index && "opacity-30",
              )}
              style={{
                height: `${high > 0 ? Math.max(0, value) / high * 100 : 0}%`,
              }}
            />
          </span>
        ))}
    </div>
  );
}

function UsageStatCard({ stat, className }: { stat: Stat; className?: string }) {
  const [active, setActive] = useState<number | null>(null);
  const series = stat.series ?? [];
  const hovering = active !== null && active < series.length;
  const pointLabel = hovering ? stat.seriesLabels?.[active] : undefined;

  return (
    // The chart keeps to the cell's foot (`mt-auto`), so a row's charts line up
    // when one cell's delta chip wraps under its value and another's does not.
    <section role="group" aria-label={stat.hint ?? stat.label} className={cx("flex min-w-0 flex-col gap-3 border-separator-border p-4", className)}>
      <div className="flex w-full flex-col gap-0.5">
        {/* The hovered point's name sits at the cell's top corner, across
            from the label, so the value and the chart never move for it. */}
        <div className="flex w-full items-baseline justify-between gap-2">
          <p className="stat-card-label min-w-0 truncate text-body-medium text-text-secondary">{stat.label}</p>
          {pointLabel && (
            <span key={pointLabel} className="shrink-0 animate-number-fade text-body-medium whitespace-nowrap text-text-tertiary">
              {pointLabel}
            </span>
          )}
        </div>
        <div className="flex w-full flex-wrap items-center gap-2">
          <p className="text-title-1-medium whitespace-nowrap text-text-primary tabular-nums">
            {hovering ? (stat.format ?? formatGrouped)(series[active]) : stat.value}
          </p>
          {/* The change is the latest value's, so it steps out while another is read. */}
          <Chip variant="bold" color={stat.deltaColor} className={hovering ? "invisible" : undefined}>
            {stat.delta}
          </Chip>
        </div>
      </div>
      {series.length === 0 && stat.caption && <span className="mt-auto text-caption-1-regular text-text-tertiary">{stat.caption}</span>}
      {series.length > 1 && <SparkBars series={series} active={hovering ? active : null} onActiveChange={setActive} />}
    </section>
  );
}

export function StatCards({ stats, columns = 2, className }: {
  stats: Stat[];
  columns?: 1 | 2;
  className?: string;
}) {
  return <div className={cx(
    "grid w-full overflow-hidden rounded-2xl border border-border-table",
    columns === 1 ? "grid-cols-1" : "grid-cols-2", className,
  )}>
    {stats.map((stat, index) => <UsageStatCard key={stat.label} stat={stat}
      className={cx(columns === 1 ? index > 0 && "border-t" : [index % 2 === 1 && "border-s", index >= 2 && "border-t"])} />)}
  </div>;
}
