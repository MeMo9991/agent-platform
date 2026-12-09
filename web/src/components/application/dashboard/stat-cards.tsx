"use client";

import { useTemplateCopy } from "@/components/foundations/template-copy/template-copy";

import { useId, useState, type ComponentType, type PointerEvent } from "react";
import {
  RiArrowDownCircleFill,
  RiArrowUpCircleFill,
  RiIndeterminateCircleFill,
  RiInformationFill,
} from "@remixicon/react";
import { Focusable } from "react-aria-components";
import { Chip } from "@/components/base/badges/chip";
import { Tooltip, TooltipTrigger } from "@/components/base/tooltip/tooltip";
import { cx } from "@/utils/cx";

/**
 * Figma source: Board UI → dashboard 1 → Frame 20 (node 3731:3160) for the
 * plain cards; the footer variant follows the same inner-tile recipe as the
 * recent hires card.
 *
 * KPI stat cards in three looks:
 *
 *   plain      icon tile, label, value, delta chip — the compact dashboard row
 *   footer     tinted gradient icon tile beside the label (plus an optional
 *              info tooltip), a display-size value, and a white footer band
 *              carrying the comparison caption and a delta pill
 *   sparkline  no fill at all: one outlined strip ruled into a cell per stat,
 *              each a label, the value with its delta chip, and a small
 *              chart of `series`: a line, or with `chart="bars"` a row of
 *              thin pills. Under the pointer the chart marks a point and
 *              the value changes to it.
 */

type IconComponent = ComponentType<{
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
}>;

export type StatCardsVariant = "plain" | "footer" | "sparkline";

/** What the sparkline variant draws: a line (default) or thin bars. */
export type StatCardsChart = "line" | "bars";

/** Tint of the footer variant's gradient icon tile. */
export type StatTone = "blue" | "orange" | "purple" | "pink" | "sky" | "emerald";

export type Stat = {
  icon: IconComponent;
  label: string;
  value: string;
  delta: string;
  deltaColor: "lime" | "rose" | "neutral";
  /** Footer variant: icon tile tint (defaults to blue). */
  tone?: StatTone;
  /** Footer variant: comparison caption in the band ("From last month"). */
  caption?: string;
  /** Footer variant: shows an info glyph with this text on hover. */
  hint?: string;
  /** Footer variant: which way the pill's arrow points, for when the
   *  direction and the colour differ (fewer open tickets is a drop and good
   *  news). Follows `deltaColor` when omitted. */
  trend?: "up" | "down";
  /** Sparkline variant: chart values, oldest first. The summary value can be their total. */
  series?: number[];
  /** Sparkline variant: a name per point ("Jul"), shown at the cell's top
   *  corner while that point is under the pointer. */
  seriesLabels?: string[];
  /** Sparkline variant: writes a hovered point's value. Default: grouped
   *  digits ("14,592"). */
  format?: (value: number) => string;
};

/** Gradient stops for the footer variant's icon tile, keyed by tone. */
const TILE_TONES: Record<StatTone, string> = {
  blue: "from-status-blue-background to-accent-600",
  orange: "from-status-yellow-background to-status-yellow-text",
  purple: "from-accent-500 to-accent-700",
  pink: "from-status-rose-background to-status-rose-text",
  sky: "from-status-cyan-background to-status-cyan-text",
  emerald: "from-status-lime-background to-status-lime-text",
};

const DELTA_STYLES: Record<
  Stat["deltaColor"],
  { icon: IconComponent; className: string; pill: string }
> = {
  lime: {
    icon: RiArrowUpCircleFill,
    className: "text-status-lime-text",
    pill: "bg-status-lime-background",
  },
  rose: {
    icon: RiArrowDownCircleFill,
    className: "text-status-rose-text",
    pill: "bg-status-rose-background",
  },
  neutral: {
    icon: RiIndeterminateCircleFill,
    className: "text-text-secondary",
    pill: "bg-background-secondary-default",
  },
};

/** Tinted pill with a direction glyph — the footer band's delta readout, in
 *  the same lime and rose the chart cards use for their trend chips. */
function DeltaPill({ delta, deltaColor, trend }: Pick<Stat, "delta" | "deltaColor" | "trend">) {
  const localize = useTemplateCopy();
  const { icon, className, pill } = DELTA_STYLES[deltaColor];
  const Icon = trend === "up" ? RiArrowUpCircleFill : trend === "down" ? RiArrowDownCircleFill : icon;
  return localize((
    <span
      className={cx(
        "flex shrink-0 items-center gap-1 rounded-full py-0.5 pe-2 ps-1",
        pill,
      )}
    >
      <Icon className={cx("size-4 shrink-0", className)} aria-hidden />
      <span className={cx("text-body-medium whitespace-nowrap tabular-nums", className)}>
        {delta}
      </span>
    </span>
  ));
}

/** Bare info glyph with a tooltip — the footer header's trailing control.
 *  Opens on hover and focus as tooltips do, and on click as well, since a
 *  glyph this small reads as a button and gets tapped. */
function StatHint({ label, hint }: { label: string; hint: string }) {
  const localize = useTemplateCopy();
  const [open, setOpen] = useState(false);
  return localize((
    <TooltipTrigger delay={200} isOpen={open} onOpenChange={setOpen}>
      <Focusable>
        <button
          type="button"
          aria-label={`About ${label}`}
          onClick={() => setOpen((isOpen) => !isOpen)}
          className="flex shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground-icon-secondary outline-none transition-colors duration-150 ease hover:text-foreground-icon-primary focus-visible:ring-2 focus-visible:ring-border-focus-ring"
        >
          <RiInformationFill className="size-5" aria-hidden />
        </button>
      </Focusable>
      <Tooltip size="md">{hint}</Tooltip>
    </TooltipTrigger>
  ));
}

function PlainStatCard({ stat }: { stat: Stat }) {
  const localize = useTemplateCopy();
  return localize((
    <section className="flex h-[132px] min-w-0 flex-col items-start justify-between rounded-2xl bg-background-secondary-default p-4">
      <div className="stat-card-heading flex w-full items-center gap-2">
        <span className="flex shrink-0 items-center rounded-md bg-stat-card-icon-background p-1.5">
          <stat.icon className="size-5 shrink-0 text-foreground-icon-primary" aria-hidden />
        </span>
        <p className="stat-card-label min-w-0 truncate text-body-medium text-text-secondary">{stat.label}</p>
      </div>
      <div className="flex w-full flex-col gap-0.5">
        <div className="flex w-full flex-wrap items-center gap-2">
          <p className="text-title-1-medium whitespace-nowrap text-text-primary">{stat.value}</p>
          <Chip variant="bold" color={stat.deltaColor}>
            {stat.delta}
          </Chip>
        </div>
      </div>
    </section>
  ));
}

function FooterStatCard({ stat }: { stat: Stat }) {
  const localize = useTemplateCopy();
  return localize((
    <section className="flex min-w-0 flex-col rounded-2xl bg-background-secondary-default p-2">
      {/* Icon tile + optional info glyph, both hanging from the same top inset */}
      <div className="flex w-full items-start justify-between gap-2.5 p-2">
        <span
          className={cx(
            "flex size-10 shrink-0 items-center justify-center rounded-2lg bg-linear-to-b",
            TILE_TONES[stat.tone ?? "blue"],
          )}
        >
          <stat.icon className="size-5 shrink-0 text-text-white" aria-hidden />
        </span>
        {stat.hint && <StatHint label={stat.label} hint={stat.hint} />}
      </div>

      {/* Label sits directly over the number, as on the plain cards */}
      <div className="flex flex-col gap-0.5 px-2 pt-2.5 pb-3.5">
        <p className="truncate text-body-medium text-text-secondary">{stat.label}</p>
        <p className="text-display-4-medium whitespace-nowrap text-text-primary tabular-nums">
          {stat.value}
        </p>
      </div>

      {/* Footer band: comparison caption + delta pill on an inner tile */}
      <div className="mt-auto flex w-full items-center justify-between gap-2 rounded-2lg bg-background-inner-default py-1.5 pe-1.5 ps-2.5 shadow-card">
        <p className="truncate text-body-regular text-text-secondary">
          {stat.caption ?? "From last month"}
        </p>
        <DeltaPill delta={stat.delta} deltaColor={stat.deltaColor} trend={stat.trend} />
      </div>
    </section>
  ));
}

/* -------------------------------------------------------------- sparkline */

/** The chart's box in its own units; it stretches to the cell's width. */
const SPARK_WIDTH = 100;
const SPARK_HEIGHT = 28;
/** Room above and below the line, so its stroke and the dot are never cut. */
const SPARK_INSET = 4;

const formatGrouped = (value: number) => value.toLocaleString("en-US");

/** Where each value sits in the chart's box. A flat series runs along the middle. */
function sparkPoints(series: number[]) {
  const low = Math.min(...series);
  const high = Math.max(...series);
  const step = series.length > 1 ? SPARK_WIDTH / (series.length - 1) : 0;
  return series.map((value, index) => ({
    x: index * step,
    y:
      high === low
        ? SPARK_HEIGHT / 2
        : SPARK_INSET + (1 - (value - low) / (high - low)) * (SPARK_HEIGHT - SPARK_INSET * 2),
  }));
}

/**
 * A smooth line through the points that never swings past one (a monotone
 * cubic), so a count that only ever grew is not drawn dipping on the way.
 */
function sparkLine(points: { x: number; y: number }[]) {
  const last = points.length - 1;
  if (last < 1) return "";
  const slope = points.slice(0, -1).map((point, i) => (points[i + 1].y - point.y) / (points[i + 1].x - point.x));
  const tangent = points.map((_, i) =>
    i === 0 ? slope[0] : i === last ? slope[last - 1] : slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2,
  );
  for (let i = 0; i < last; i++) {
    if (slope[i] === 0) {
      tangent[i] = 0;
      tangent[i + 1] = 0;
      continue;
    }
    const a = tangent[i] / slope[i];
    const b = tangent[i + 1] / slope[i];
    const reach = a * a + b * b;
    if (reach > 9) {
      tangent[i] = (3 / Math.sqrt(reach)) * a * slope[i];
      tangent[i + 1] = (3 / Math.sqrt(reach)) * b * slope[i];
    }
  }
  let path = `M${points[0].x} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < last; i++) {
    const third = (points[i + 1].x - points[i].x) / 3;
    path += ` C${(points[i].x + third).toFixed(2)} ${(points[i].y + tangent[i] * third).toFixed(2)} ${(points[i + 1].x - third).toFixed(2)} ${(points[i + 1].y - tangent[i + 1] * third).toFixed(2)} ${points[i + 1].x.toFixed(2)} ${points[i + 1].y.toFixed(2)}`;
  }
  return path;
}

/**
 * The small chart: an accent line over a fade of the same colour, with a dot
 * on the latest point, or on the hovered one beside a hairline. Time runs
 * left to right in every language, as on the chart cards.
 */
function Sparkline({
  series,
  active,
  onActiveChange,
}: {
  series: number[];
  active: number | null;
  onActiveChange: (index: number | null) => void;
}) {
  const fade = useId();
  const points = sparkPoints(series);
  const line = sparkLine(points);
  const marked = points[active ?? points.length - 1];

  const follow = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = box.width > 0 ? (event.clientX - box.left) / box.width : 0;
    onActiveChange(Math.min(series.length - 1, Math.max(0, Math.round(share * (series.length - 1)))));
  };

  return (
    <div
      aria-hidden
      dir="ltr"
      className="relative mt-auto w-full text-accent-500"
      style={{ height: SPARK_HEIGHT }}
      onPointerEnter={follow}
      onPointerMove={follow}
      onPointerLeave={() => onActiveChange(null)}
      onPointerCancel={() => onActiveChange(null)}
    >
      <svg
        viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
        preserveAspectRatio="none"
        className="absolute inset-0 size-full overflow-visible"
      >
        <defs>
          <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.2" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={`${line} L${SPARK_WIDTH} ${SPARK_HEIGHT} L0 ${SPARK_HEIGHT} Z`} fill={`url(#${fade})`} />
        <path
          d={line}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {active !== null && (
        <span
          className="absolute inset-y-0 w-px -translate-x-1/2 bg-border-button-default"
          style={{ left: `${marked.x}%` }}
        />
      )}
      <span
        className="absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current"
        style={{ left: `${marked.x}%`, top: `${(marked.y / SPARK_HEIGHT) * 100}%` }}
      />
    </div>
  );
}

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

function SparklineStatCard({ stat, chart, className }: { stat: Stat; chart: StatCardsChart; className?: string }) {
  const localize = useTemplateCopy();
  const [active, setActive] = useState<number | null>(null);
  const series = stat.series ?? [];
  const hovering = active !== null && active < series.length;
  const pointLabel = hovering ? stat.seriesLabels?.[active] : undefined;
  const bars = chart === "bars";

  return localize((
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
      {series.length > 1 &&
        (bars ? (
          <SparkBars series={series} active={hovering ? active : null} onActiveChange={setActive} />
        ) : (
          <Sparkline series={series} active={hovering ? active : null} onActiveChange={setActive} />
        ))}
    </section>
  ));
}

export function StatCards({
  variant = "plain",
  chart = "line",
  stats,
  count,
  columns = 4,
  className,
}: {
  variant?: StatCardsVariant;
  /** Sparkline variant: draw `series` as a line (default) or as thin bars. */
  chart?: StatCardsChart;
  /** KPI cards to render. */
  stats: Stat[];
  /** How many KPI cards to render (from the start of the list). */
  count?: number;
  /** Columns at the widest breakpoint - 2 keeps the grid two-up for
   *  narrower hosts (docs previews, split layouts), 1 pins a single
   *  column at every width. */
  columns?: 1 | 2 | 4;
  className?: string;
}) {
  const localize = useTemplateCopy();
  const shownItems = stats.slice(0, count ?? stats.length);

  if (variant === "sparkline") {
    return localize((
      <div
        className={cx(
          "grid w-full overflow-hidden rounded-2xl border border-border-table",
          columns === 1 ? "grid-cols-1" : "grid-cols-2",
          columns === 4 && "lg:grid-cols-4",
          className,
        )}
      >
        {shownItems.map((stat, index) => (
          <SparklineStatCard
            key={stat.label}
            stat={stat}
            chart={chart}
            // The hairlines between the cells: one above every row but the
            // first, one before every cell but a row's first.
            className={cx(
              columns === 1
                ? index > 0 && "border-t"
                : [index % 2 === 1 && "border-s", index >= 2 && "border-t"],
              columns === 4 && ["lg:border-t-0", index > 0 && "lg:border-s"],
            )}
          />
        ))}
      </div>
    ));
  }

  return localize((
    <div
      className={cx(
        "grid w-full gap-4",
        // The footer cards carry a display-size value, so they go one per
        // row on phones where the plain cards still fit two up.
        columns === 1
          ? "grid-cols-1"
          : variant === "footer"
            ? "grid-cols-1 sm:grid-cols-2"
            : "grid-cols-2",
        columns === 4 && (variant === "footer" ? "xl:grid-cols-4" : "lg:grid-cols-4"),
        className,
      )}
    >
      {shownItems.map((stat) =>
        variant === "footer" ? (
          <FooterStatCard key={stat.label} stat={stat} />
        ) : (
          <PlainStatCard key={stat.label} stat={stat} />
        ),
      )}
    </div>
  ));
}
