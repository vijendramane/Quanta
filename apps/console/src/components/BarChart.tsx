import { useMemo, useRef, useState } from "react";

/**
 * Single-series daily bar chart. One hue (the brand accent), thin rounded bars with a
 * 2px gap, recessive grid, and a hover/focus tooltip per bar (value first, date second).
 */
export function BarChart({
  days,
  values,
  label,
  format = (n) => new Intl.NumberFormat().format(n),
  height = 160,
}: {
  days: string[];
  values: number[];
  label: string;
  format?: (n: number) => string;
  height?: number;
}) {
  const W = 640;
  const H = height;
  const pad = { l: 44, r: 8, t: 10, b: 22 };
  const max = Math.max(1, ...values);
  const ticks = useMemo(() => niceTicks(max), [max]);
  const top = ticks[ticks.length - 1]!;
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const n = Math.max(1, values.length);
  const slot = iw / n;
  const gap = Math.min(2 + slot * 0.25, 10);
  const bw = Math.max(1, slot - gap);
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const y = (v: number) => pad.t + ih - (v / top) * ih;
  const labelEvery = Math.ceil(n / 8);

  return (
    <div className="chart" ref={box} style={{ position: "relative" }}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${label}, daily`} onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line className="axis" x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} strokeWidth={1} strokeDasharray={t === 0 ? undefined : "2 4"} />
            <text x={pad.l - 8} y={y(t) + 4} textAnchor="end">{compactNum(t)}</text>
          </g>
        ))}
        {values.map((v, i) => {
          const x = pad.l + i * slot + gap / 2;
          const h = Math.max(0, y(0) - y(v));
          const r = Math.min(4, bw / 2, h);
          return (
            <g
              key={days[i]}
              tabIndex={0}
              role="img"
              aria-label={`${prettyDay(days[i]!)}: ${format(v)} ${label}`}
              onMouseEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
              style={{ outline: "none" }}
            >
              {/* hit target: the whole column, bigger than the bar */}
              <rect x={pad.l + i * slot} y={pad.t} width={slot} height={ih} fill="transparent" />
              {h > 0 && (
                <path
                  d={roundedTop(x, y(v), bw, h, r)}
                  fill="var(--accent)"
                  opacity={hover === null || hover === i ? 1 : 0.55}
                />
              )}
              {i % labelEvery === 0 && (
                <text x={x + bw / 2} y={H - 6} textAnchor="middle">{shortDay(days[i]!)}</text>
              )}
            </g>
          );
        })}
      </svg>
      {hover !== null && (
        <div
          className="tip"
          style={{
            left: `${((pad.l + hover * slot + slot / 2) / W) * 100}%`,
            top: `${(y(values[hover]!) / H) * 100}%`,
          }}
        >
          <b>{format(values[hover]!)}</b> <span style={{ opacity: 0.75 }}>· {prettyDay(days[hover]!)}</span>
        </div>
      )}
    </div>
  );
}

function roundedTop(x: number, y: number, w: number, h: number, r: number): string {
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function niceTicks(max: number): number[] {
  const raw = max / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out = [];
  for (let v = 0; v <= max + step * 0.999; v += step) out.push(Math.round(v * 100) / 100);
  return out.length < 2 ? [0, 1] : out;
}

function compactNum(n: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n);
}
function shortDay(d: string): string {
  const [, m, day] = d.split("-");
  return `${Number(day)}/${Number(m)}`;
}
function prettyDay(d: string): string {
  return new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}
