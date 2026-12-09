import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import type { z } from "zod";
import type { ReportBars, ReportList, ReportSeries, ReportTable } from "@owneverything/contracts";
import { formatDateTime, type RecordNavigation } from "@owneverything/core/web";
import {
  age,
  formatValue,
  NO_DATA,
  tickLabel,
  ticks,
  weekLabel,
  weekRange,
} from "./format.ts";

type Series = z.infer<typeof ReportSeries>;
type Bars = z.infer<typeof ReportBars>;
type Table = z.infer<typeof ReportTable>;
type List = z.infer<typeof ReportList>;

/** Hand-written SVG charts (no charting dependency), drawn from action results. */

function useWidth(initial = 560) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(initial);
  // Charts render only in the browser, after their report has loaded, so the
  // plot is measured before its first paint.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setWidth(Math.max(180, Math.floor(element.clientWidth)));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Hover and arrow-key focus over week positions; the same readout for both. */
function useWeekFocus(count: number) {
  const [index, setIndex] = useState<number | null>(null);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const step = event.key === "ArrowRight" ? 1 : -1;
      setIndex((i) => Math.min(count - 1, Math.max(0, (i ?? count) + step)));
    } else if (event.key === "Escape") setIndex(null);
  };
  return {
    index,
    setIndex,
    focusProps: {
      tabIndex: 0,
      onKeyDown,
      onFocus: () => setIndex((i) => i ?? count - 1),
      onBlur: () => setIndex(null),
    },
  };
}

function bandIndex(event: PointerEvent<SVGElement>, left: number, band: number, count: number) {
  const box = event.currentTarget.ownerSVGElement?.getBoundingClientRect() ??
    event.currentTarget.getBoundingClientRect();
  const x = event.clientX - box.left - left;
  return Math.min(count - 1, Math.max(0, Math.floor(x / band)));
}

function TableView({
  caption,
  head,
  rows,
}: {
  caption: string;
  head: string[];
  rows: { key: string; cells: string[] }[];
}) {
  return (
    <details className="report-table-view">
      <summary>Show as table</summary>
      <div className="table-scroll">
        <table className="list-table">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              {head.map((h, i) => (
                <th key={h} scope="col" className={i ? "numeric" : undefined}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                {row.cells.map((cell, i) =>
                  i === 0 ? (
                    <th key={i} scope="row">
                      {cell}
                    </th>
                  ) : (
                    <td key={i} className={cell === NO_DATA ? "numeric muted" : "numeric"}>
                      {cell}
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function weekTable(series: Series) {
  return (
    <TableView
      caption={series.title}
      head={["Week (UTC)", ...series.lines.map((l) => l.label)]}
      rows={series.weeks.map((week, i) => ({
        key: week,
        cells: [
          weekRange(week),
          ...series.lines.map((l) =>
            formatValue(l.values[i] ?? null, series.unit, series.currency),
          ),
        ],
      }))}
    />
  );
}

const lineClass = ["report-s1", "report-s2", "report-s3"];

function Readout({
  series,
  index,
  x,
  width,
}: {
  series: Series;
  index: number;
  x: number;
  width: number;
}) {
  const week = series.weeks[index];
  if (!week) return null;
  const flip = x > width - 170;
  return (
    <div className="report-tooltip" style={flip ? { right: width - x + 10 } : { left: x + 10 }}>
      <small>Week of {weekRange(week)}</small>
      {series.lines.map((line, i) => (
        <div key={line.key} className="report-tooltip-row">
          {series.lines.length > 1 && <i className={`report-key ${lineClass[i]}`} aria-hidden="true" />}
          <strong>{formatValue(line.values[index] ?? null, series.unit, series.currency)}</strong>
          {series.lines.length > 1 && <span>{line.label}</span>}
        </div>
      ))}
    </div>
  );
}

function xLabels(weeks: string[], plotWidth: number) {
  const every = Math.max(1, Math.ceil(weeks.length / Math.max(1, Math.floor(plotWidth / 64))));
  return weeks
    .map((week, i) => ({ week, i }))
    .filter(({ i }) => (weeks.length - 1 - i) % every === 0);
}

/** Up to three weekly series on one axis; a crosshair snaps to the week. */
export function LineChart({ series }: { series: Series }) {
  const [ref, width] = useWidth();
  const n = series.weeks.length;
  const { index, setIndex, focusProps } = useWeekFocus(n);
  const descId = useId();
  const left = 40;
  const right = 16;
  const top = 10;
  const plot = 168;
  const height = top + plot + 26;
  const plotWidth = Math.max(40, width - left - right);
  const band = plotWidth / Math.max(1, n);
  const values = series.lines.flatMap((l) => l.values).filter((v): v is number => v !== null);
  const scale = series.unit === "percent" ? [0, 25, 50, 75, 100] : ticks(Math.max(0, ...values));
  const max = scale.at(-1) || 1;
  const x = (i: number) => left + (i + 0.5) * band;
  const y = (v: number) => top + plot - (v / max) * plot;
  const paths = series.lines.map((line) => {
    const segments: string[] = [];
    let current = "";
    line.values.forEach((v, i) => {
      if (v === null) {
        if (current) segments.push(current);
        current = "";
      } else current += `${current ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    });
    if (current) segments.push(current);
    return segments;
  });
  const empty = series.lines.every((l) => l.values.every((v) => v === null));
  return (
    <figure className="report-chart">
      <figcaption>
        <span className="report-chart-title">{series.title}</span>
        <span className="report-definition" id={descId}>{series.definition}</span>
      </figcaption>
      {series.lines.length > 1 && (
        <ul className="report-legend" aria-label="Legend">
          {series.lines.map((line, i) => (
            <li key={line.key}>
              <i className={`report-key ${lineClass[i]}`} aria-hidden="true" />
              {line.label}
            </li>
          ))}
        </ul>
      )}
      <div ref={ref} className="report-plot">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`${series.title}. ${empty ? "No data." : "Use the left and right arrow keys to read each week."}`}
          aria-describedby={descId}
          {...focusProps}
        >
          {series.weeks.map((week, i) =>
            series.lines.every((l) => l.values[i] === null) ? (
              <rect key={week} className="report-nodata" x={left + i * band} y={top} width={band} height={plot} />
            ) : null,
          )}
          {scale.map((t) => (
            <g key={t}>
              <line className={t === 0 ? "report-baseline" : "report-gridline"} x1={left} x2={left + plotWidth} y1={y(t)} y2={y(t)} />
              <text className="report-tick" x={left - 6} y={y(t)} dy="0.32em" textAnchor="end">
                {tickLabel(t, series.unit, series.currency)}
              </text>
            </g>
          ))}
          {xLabels(series.weeks, plotWidth).map(({ week, i }) => (
            <text key={week} className="report-tick" x={x(i)} y={top + plot + 17} textAnchor="middle">
              {weekLabel(week)}
            </text>
          ))}
          {index !== null && (
            <line className="report-crosshair" x1={x(index)} x2={x(index)} y1={top} y2={top + plot} />
          )}
          {paths.map((segments, li) =>
            segments.map((d, si) => (
              <path key={`${li}-${si}`} className={`report-line ${lineClass[li]}`} d={d} />
            )),
          )}
          {series.lines.map((line, li) =>
            line.values.map((v, i) => {
              const isolated =
                v !== null && (line.values[i - 1] ?? null) === null && (line.values[i + 1] ?? null) === null;
              const last = v !== null && i === n - 1;
              return v !== null && (isolated || last || index === i) ? (
                <circle key={`${li}-${i}`} className={`report-dot ${lineClass[li]}`} cx={x(i)} cy={y(v)} r={4} />
              ) : null;
            }),
          )}
          <rect
            className="report-hit"
            x={left}
            y={top}
            width={plotWidth}
            height={plot}
            onPointerMove={(e) => setIndex(bandIndex(e, left, band, n))}
            onPointerLeave={() => setIndex(null)}
          />
        </svg>
        <div role="status">
          {index !== null && <Readout series={series} index={index} x={x(index)} width={width} />}
        </div>
      </div>
      {series.weeks.some((_, i) => series.lines.every((l) => l.values[i] === null)) && (
        <p className="report-chart-note"><i className="report-key report-nodata-key" aria-hidden="true" /> Shaded weeks: no data.</p>
      )}
      {weekTable(series)}
    </figure>
  );
}

/** One small column chart per series, all on the same scale. */
export function SmallMultiples({ series }: { series: Series }) {
  const values = series.lines.flatMap((l) => l.values).filter((v): v is number => v !== null);
  const scale = ticks(Math.max(0, ...values), 2);
  const max = scale.at(-1) || 1;
  const descId = useId();
  return (
    <figure className="report-chart">
      <figcaption>
        <span className="report-chart-title">{series.title}</span>
        <span className="report-definition" id={descId}>{series.definition}</span>
      </figcaption>
      <div className={`report-multiples${series.lines.length === 1 ? " single" : ""}`}>
        {series.lines.map((line) => (
          <Columns key={line.key} series={series} line={line} max={max} scale={scale} describedBy={descId} />
        ))}
      </div>
      {series.weeks.some((_, i) => series.lines.some((l) => l.values[i] === null)) && (
        <p className="report-chart-note"><i className="report-key report-nodata-key" aria-hidden="true" /> Shaded weeks: no data.</p>
      )}
      {weekTable(series)}
    </figure>
  );
}

function Columns({
  series,
  line,
  max,
  scale,
  describedBy,
}: {
  series: Series;
  line: Series["lines"][number];
  max: number;
  scale: number[];
  describedBy: string;
}) {
  const [ref, width] = useWidth(240);
  const n = series.weeks.length;
  const { index, setIndex, focusProps } = useWeekFocus(n);
  const left = 32;
  const right = 4;
  const top = 6;
  const plot = series.lines.length === 1 ? 140 : 72;
  const height = top + plot + 22;
  const plotWidth = Math.max(40, width - left - right);
  const band = plotWidth / Math.max(1, n);
  const barWidth = Math.max(2, Math.min(24, band - 2));
  const y = (v: number) => top + plot - (v / max) * plot;
  const total = line.values.reduce<number | null>(
    (sum, v) => (v === null ? sum : (sum ?? 0) + v),
    null,
  );
  const only: Series = { ...series, lines: [line] };
  return (
    <div>
      <div className="report-multiple-head">
        <span>{line.label}</span>
        <strong>{formatValue(total, series.unit, series.currency)}</strong>
      </div>
      <div ref={ref} className="report-plot">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`${series.title}: ${line.label}, ${formatValue(total, series.unit, series.currency)} in the window. Use the left and right arrow keys to read each week.`}
          aria-describedby={describedBy}
          {...focusProps}
        >
          {scale.map((t) => (
            <g key={t}>
              <line className={t === 0 ? "report-baseline" : "report-gridline"} x1={left} x2={left + plotWidth} y1={y(t)} y2={y(t)} />
              {t > 0 && (
                <text className="report-tick" x={left - 5} y={y(t)} dy="0.32em" textAnchor="end">
                  {tickLabel(t, series.unit, series.currency)}
                </text>
              )}
            </g>
          ))}
          {line.values.map((v, i) => {
            const cx = left + (i + 0.5) * band;
            if (v === null)
              return <rect key={i} className="report-nodata" x={left + i * band} y={top} width={band} height={plot} />;
            if (v <= 0) return null;
            const h = Math.max(1, (v / max) * plot);
            const r = Math.min(4, barWidth / 2, h);
            const x0 = cx - barWidth / 2;
            const y0 = top + plot - h;
            return (
              <path
                key={i}
                className={`report-column${index === i ? " active" : ""}`}
                d={`M${x0},${top + plot}V${y0 + r}Q${x0},${y0} ${x0 + r},${y0}H${x0 + barWidth - r}Q${x0 + barWidth},${y0} ${x0 + barWidth},${y0 + r}V${top + plot}Z`}
              />
            );
          })}
          {xLabels(series.weeks, plotWidth).filter((_, i, all) => series.lines.length === 1 || i === 0 || i === all.length - 1).map(({ week, i }) =>
            // The last week's label ends at the plot's edge, so it stays inside the chart.
            i === n - 1 ? (
              <text key={week} className="report-tick" x={left + plotWidth} y={top + plot + 15} textAnchor="end">
                {weekLabel(week)}
              </text>
            ) : (
              <text key={week} className="report-tick" x={left + (i + 0.5) * band} y={top + plot + 15} textAnchor="middle">
                {weekLabel(week)}
              </text>
            ),
          )}
          <rect
            className="report-hit"
            x={left}
            y={top}
            width={plotWidth}
            height={plot}
            onPointerMove={(e) => setIndex(bandIndex(e, left, band, n))}
            onPointerLeave={() => setIndex(null)}
          />
        </svg>
        <div role="status">
          {index !== null && (
            <Readout series={only} index={index} x={left + (index + 0.5) * band} width={width} />
          )}
        </div>
      </div>
    </div>
  );
}

export function WeeklyChart({ series }: { series: Series }) {
  return series.form === "lines" ? <LineChart series={series} /> : <SmallMultiples series={series} />;
}

/** Horizontal bars with the value at each tip. `rowStart` puts the chart first in a new row of the grid. */
export function BarChart({ bars, rowStart = false }: { bars: Bars; rowStart?: boolean }) {
  const max = Math.max(0, ...bars.rows.map((r) => r.value ?? 0)) || 1;
  const rows = bars.rows.map((row) => ({ ...row, text: formatValue(row.value, bars.unit, bars.currency) }));
  // Bars share the track that is left beside the longest value label, so lengths
  // stay proportional and no label runs past its row.
  const reserve = Math.max(0, ...rows.map((row) => row.text.length + (row.detail ? row.detail.length + 1 : 0)));
  return (
    <figure className={`report-chart${rowStart ? " report-row-start" : ""}`}>
      <figcaption>
        <span className="report-chart-title">{bars.title}</span>
        <span className="report-definition">{bars.definition}</span>
      </figcaption>
      {rows.length === 0 ? (
        <p className="module-empty">Nothing to show in this window.</p>
      ) : (
        <ul className="report-bars" style={{ "--report-bar-reserve": `${reserve}ch` } as CSSProperties}>
          {rows.map((row) => (
            <li key={row.key} title={`${row.label}: ${row.text}${row.detail ? `, ${row.detail}` : ""}`}>
              <span className="report-bar-label">{row.label}</span>
              <span className="report-bar-track">
                {row.value !== null && row.value > 0 && (
                  <span className="report-bar" style={{ "--report-bar-share": row.value / max } as CSSProperties} />
                )}
                <span className={`report-bar-value${row.value === null ? " report-no-data" : ""}`}>
                  {row.text}
                  {row.detail && <small>{row.detail}</small>}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}

export function MatrixTable({ table }: { table: Table }) {
  return (
    <figure className="report-chart">
      <figcaption>
        <span className="report-chart-title">{table.title}</span>
        <span className="report-definition">{table.definition}</span>
      </figcaption>
      {table.rows.length === 0 ? (
        <p className="module-empty">Nothing to show.</p>
      ) : (
        <div className="table-scroll">
          <table className="list-table">
            <thead>
              <tr>
                <th scope="col">{table.rowHeader}</th>
                {table.columns.map((c) => (
                  <th key={c.key} scope="col" className="numeric">{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row) => (
                <tr key={row.key}>
                  <th scope="row">{row.label}</th>
                  {row.values.map((v, i) => (
                    <td key={i} className="numeric">{formatValue(v, "count", null)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
}

/** Records in a set order, such as the oldest open tasks. A row opens its record. */
export function RecordList({ list, records }: { list: List; records?: RecordNavigation | undefined }) {
  const aged = list.rows.some((row) => row.at);
  return (
    <figure className="report-chart">
      <figcaption>
        <span className="report-chart-title">{list.title}</span>
        <span className="report-definition">{list.definition}</span>
      </figcaption>
      {list.rows.length === 0 ? (
        <p className="module-empty">Nothing to show.</p>
      ) : (
        <div className="table-scroll">
          <table className="list-table report-list">
            <caption className="sr-only">{list.title}</caption>
            <thead>
              <tr>
                <th scope="col"><span className="sr-only">Record</span></th>
                {aged && <th scope="col"><span className="sr-only">Age</span></th>}
              </tr>
            </thead>
            <tbody>
              {list.rows.map(({ key, label, detail, reference, at }) => (
                <tr key={key}>
                  <td>
                    <div className="report-list-item">
                      {reference && records ? (
                        <button type="button" className="record-link" onClick={() => records.open(reference)}>
                          <span>{label}</span>
                        </button>
                      ) : (
                        <span>{label}</span>
                      )}
                      <small>
                        {detail}
                        {at && <span className="report-list-age"> · open {age(at)}</span>}
                      </small>
                    </div>
                  </td>
                  {aged && (
                    <td className="numeric">
                      {at && (
                        <time dateTime={at} title={formatDateTime(at)}>
                          open {age(at)}
                        </time>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
}
