import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { scaleLinear } from "d3-scale";

import type { Cycle } from "../api/positions.ts";
import { price } from "../format.ts";
import { LADDER_LAYOUT_WIDTH, placeLadderLabels } from "./priceLadder.ts";

// A price ladder drawn with a d3 scale: breakeven (or cost basis once assigned), the strike and the current
// price. Labels alternate above the axis when they would otherwise sit on each other.

interface Mark {
  label: string;
  value: number;
  now?: boolean;
}

/** The marks the ladder shows for cycle, lowest first. */
function stripMarks(cycle: Cycle): Mark[] {
  const marks: Mark[] = [];
  if (cycle.sharesHeld > 0 && cycle.costBasis !== null) {
    marks.push({ label: "cost basis", value: cycle.costBasis });
    if (cycle.putStrike !== null) {
      marks.push({ label: "assigned at", value: cycle.putStrike });
    }
  } else if (cycle.breakeven !== null) {
    marks.push({ label: "breakeven", value: cycle.breakeven });
  }
  if (cycle.openOption !== null) {
    marks.push({
      label: cycle.openOption.right === "put" ? "put strike" : "call strike",
      value: cycle.openOption.strike,
    });
  }
  if (cycle.prices.underlying !== null) {
    marks.push({ label: "now", value: cycle.prices.underlying.value, now: true });
  }
  return marks.sort((a, b) => a.value - b.value);
}

const WIDTH = 640;
const LEFT = 8;
const RIGHT = 8;

export function PriceStrip({ cycle }: { cycle: Cycle }) {
  const marks = stripMarks(cycle);
  const stripRef = useRef<HTMLDivElement>(null);
  const [stripWidth, setStripWidth] = useState(0);
  // The strip is not in the document while there are no marks, so this must run again when it mounts.
  // Later size changes come from the observer itself, which is why the cycle values are not a dependency.
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!el) {
      return;
    }
    const apply = () => setStripWidth(el.clientWidth);
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => observer.disconnect();
  }, [marks.length]);
  if (marks.length === 0) {
    return null;
  }

  const low = marks[0].value;
  const high = marks[marks.length - 1].value;
  const pad = Math.max((high - low) * 0.08, high * 0.01, 0.01);
  const x = scaleLinear()
    .domain([low - pad, high + pad])
    .range([LEFT, WIDTH - RIGHT]);
  const label = marks.map((mark) => `${mark.label} ${price(mark.value)}`).join(", ");
  // jsdom reports no width, so the first placement uses the tested fallback. A measured strip
  // uses its own width, which keeps an edge label on its tick instead of a 360px guess.
  const placed = placeLadderLabels(
    marks.map((mark) => ({
      key: mark.label,
      text: `${mark.label} ${price(mark.value)}`,
      center: x(mark.value) / WIDTH,
    })),
    stripWidth > 0 ? stripWidth : LADDER_LAYOUT_WIDTH,
  );
  const rows = placed.reduce((count, item) => Math.max(count, item.row + 1), 1);
  const byKey = new Map(marks.map((mark) => [mark.label, mark]));

  const name = `Price ladder for ${cycle.underlying}`;
  return (
    <div className="price-strip" ref={stripRef} style={{ height: 28 + rows * 18 }}>
      <svg role="img" aria-label={`${name}: ${label}`} viewBox={`0 0 ${WIDTH} 32`} preserveAspectRatio="none">
        <title>{name}</title>
        <line className="axis" vectorEffect="non-scaling-stroke" x1={LEFT} y1={16} x2={WIDTH - RIGHT} y2={16} />
        {placed.map((item) => (
          <line
            key={item.key}
            className={byKey.get(item.key)?.now ? "mark now" : "mark"}
            vectorEffect="non-scaling-stroke"
            x1={x(byKey.get(item.key)?.value ?? 0)}
            y1={4}
            x2={x(byKey.get(item.key)?.value ?? 0)}
            y2={16}
          />
        ))}
      </svg>
      <div className="price-strip-labels" aria-hidden="true">
        {placed.map((item) => {
          const tick = x(byKey.get(item.key)?.value ?? 0) / WIDTH;
          const nudged = Math.abs(item.center - tick) > 0.01;
          return (
            <Fragment key={item.key}>
              {nudged && (
                <span
                  className="leader"
                  style={{
                    left: `${Math.min(item.center, tick) * 100}%`,
                    width: `${Math.abs(item.center - tick) * 100}%`,
                    top: item.row * 18 + 14,
                  }}
                />
              )}
              <span
                className={byKey.get(item.key)?.now ? "now" : undefined}
                style={{ left: `${item.center * 100}%`, top: item.row * 18 }}
              >
                {item.text}
              </span>
            </Fragment>
          );
        })}
      </div>
      <ul className="visually-hidden">
        {marks.map((mark) => (
          <li key={mark.label}>
            {mark.label} {price(mark.value)}
          </li>
        ))}
      </ul>
    </div>
  );
}
