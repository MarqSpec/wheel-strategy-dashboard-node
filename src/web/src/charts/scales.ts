import { scaleLinear } from "d3-scale";
import { line as d3Line } from "d3-shape";

// d3 scales and lines for the charts. The page paints them with CSS variables, so both themes share one drawing.
// reference: D-20, the wheel's decision, recorded in its ARCHITECTURE.md (above)

/** A 0–1 rate as a bar width, from a d3 scale. */
export function rateWidth(rate: number, width: number): number {
  const scale = scaleLinear().domain([0, 1]).range([0, width]).clamp(true);
  return scale(rate);
}

/** A positive rate that would round to 0% is written `<1%`, matching the sliver on the bar. */
export function rateText(rate: number): string {
  if (rate > 0 && rate < 0.005) {
    return "<1%";
  }
  return `${Math.round(rate * 100)}%`;
}

/** The equity stroke and its fill, lowest at the bottom. d3 draws the line; one decimal matches the geometry. */
export function equityPaths(
  values: readonly number[],
  width: number,
  height: number,
): { stroke: string; fill: string; baseline: number } {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const y = scaleLinear().domain([min, max]).range([height, 0]);
  const x = scaleLinear()
    .domain([0, Math.max(values.length - 1, 1)])
    .range([0, width]);
  const stroke =
    d3Line<number>()
      .x((_, i) => x(i))
      .y((value) => y(value))
      .digits(1)(values) ?? "";
  const lastX = x(values.length - 1).toFixed(1);
  const fill = `${stroke.replaceAll(",", " ")} L${lastX} ${height.toFixed(1)} L${x(0).toFixed(1)} ${height.toFixed(1)} Z`;
  return { stroke, fill, baseline: y(values[0]) };
}

/** A sparkline path. A null value starts a new segment instead of being drawn as zero. */
export function sparkPath(values: readonly (number | null)[], width: number, height: number): string {
  const known = values.filter((value): value is number => value !== null);
  if (known.length === 0) {
    return "";
  }
  const y = scaleLinear()
    .domain([Math.min(...known), Math.max(...known)])
    .range([height, 0]);
  const x = scaleLinear()
    .domain([0, Math.max(values.length - 1, 1)])
    .range([0, width]);
  return (
    d3Line<number | null>()
      .defined((value): value is number => value !== null)
      .x((_, i) => x(i))
      .y((value) => y(value ?? 0))
      .digits(1)(values) ?? ""
  );
}

/** Where a price sits on a ladder, as a fraction from 0 to 1. */
export function ladderFraction(value: number, low: number, high: number): number {
  const scale = scaleLinear().domain([low, high]).range([0, 1]).clamp(true);
  return scale(value);
}
