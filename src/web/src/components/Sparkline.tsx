import { sparkPath } from "../charts/scales.ts";

// A small line of a series, oldest on the left (FR-7). A missing value (null) breaks the line rather than reading as
// zero (FR-17). The label says what the line shows, for anyone who cannot see it. d3 scales and draws the line.

const WIDTH = 72;
const HEIGHT = 18;

export function Sparkline({
  values,
  label,
  height = HEIGHT,
}: {
  values: readonly (number | null)[];
  label: string;
  height?: number;
}) {
  const path = sparkPath(values, WIDTH, height);
  const readings = values.map((value) => (value === null ? "missing" : String(value))).join(", ");
  return (
    <span className="sparkline">
      <svg role="img" aria-label={label} width={WIDTH} height={height} viewBox={`-1 -1 ${WIDTH + 2} ${height + 2}`}>
        <title>{label}</title>
        {path !== "" && <path d={path} fill="none" stroke="currentColor" strokeWidth="1.2" />}
      </svg>
      <span className="visually-hidden">{readings === "" ? "no readings" : readings}</span>
    </span>
  );
}
