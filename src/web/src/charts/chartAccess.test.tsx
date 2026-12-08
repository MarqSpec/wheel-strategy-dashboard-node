/// <reference types="node" />
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { scaleLinear } from "d3-scale";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { PriceStrip } from "../components/PriceStrip.tsx";
import { LADDER_LAYOUT_WIDTH, placeLadderLabels, type LadderMark } from "../components/priceLadder.ts";
import { Sparkline } from "../components/Sparkline.tsx";
import { price } from "../format.ts";
import { callOpen, putOpen } from "../test/cycles.ts";
import { RateChart } from "./RateChart.tsx";

// The longest label History gives a rate chart (History.tsx, cutoffFirst).
// jsdom does not load index.css, so a unit test cannot see that the bars share one grid and
// start at the same x. That alignment is checked in the browser against the History page.
const longestOutcome = "Would have hit a cutoff first";

/** The same tick fractions PriceStrip gives the ladder, so a test can tell a measured width from the 360 fallback. */
function ladderMarks(cycle: typeof callOpen): LadderMark[] {
  const points = [
    { key: "cost basis", value: cycle.costBasis },
    { key: "assigned at", value: cycle.putStrike },
    { key: "call strike", value: cycle.openOption?.strike ?? null },
    { key: "now", value: cycle.prices.underlying?.value ?? null },
  ].filter((mark): mark is { key: string; value: number } => mark.value !== null);
  points.sort((a, b) => a.value - b.value);
  const low = points[0].value;
  const high = points[points.length - 1].value;
  const pad = Math.max((high - low) * 0.08, high * 0.01, 0.01);
  const x = scaleLinear()
    .domain([low - pad, high + pad])
    .range([8, 632]);
  return points.map((mark) => ({
    key: mark.key,
    text: `${mark.key} ${price(mark.value)}`,
    center: x(mark.value) / 640,
  }));
}

describe("chart access", () => {
  it("should name a rate chart and repeat its rows as hidden text", () => {
    render(
      <RateChart
        title="Assignment rate by delta at entry"
        rows={[
          { label: "0.15–0.20", rate: 0.06 },
          { label: "0.20–0.25", rate: 0.14 },
        ]}
      />,
    );

    const chart = screen.getByRole("img", { name: "Assignment rate by delta at entry" });
    expect(chart.querySelector("title")).toHaveTextContent("Assignment rate by delta at entry");
    expect(screen.getByText("0.15–0.20 6%. 0.20–0.25 14%")).toHaveClass("visually-hidden");
  });

  it("should fill a bar in proportion to its rate and place the value at that end", () => {
    const { container } = render(
      <RateChart
        title="Rates"
        rows={[
          { label: "Assigned", rate: 0.136 },
          { label: "Full", rate: 1 },
          { label: "Tiny", rate: 0.0001 },
        ]}
      />,
    );

    const widths = Array.from(container.querySelectorAll(".rate-bar rect")).map((rect) =>
      Number(rect.getAttribute("width")),
    );
    expect(widths[0] / 160).toBeCloseTo(0.136, 5);
    expect(widths[1]).toBe(160);
    expect(widths[2]).toBe(1);
    expect(screen.getByText("14%").style.left).toBe(
      `calc(${(widths[0] / 160) * 100}% - ${widths[0] / 160} * var(--value-gutter))`,
    );
    expect(screen.getByText("100%").style.left).toBe("calc(100% - 1 * var(--value-gutter))");
  });

  it("should draw nothing for 0% and say <1% for a sliver that would round to zero", () => {
    const { container } = render(
      <RateChart
        title="Rates"
        rows={[
          { label: "None", rate: 0 },
          { label: "Sliver", rate: 0.001 },
        ]}
      />,
    );

    const widths = Array.from(container.querySelectorAll(".rate-bar rect")).map((rect) =>
      Number(rect.getAttribute("width")),
    );
    expect(widths).toEqual([0, 1]);
    expect(screen.getByText("0%")).toBeInTheDocument();
    expect(screen.getByText("<1%")).toBeInTheDocument();
    expect(screen.getByText("None 0%. Sliver <1%")).toHaveClass("visually-hidden");
  });

  it("should keep the value gutter at 4.8ch", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../index.css"), "utf8");

    expect(css).toContain("--value-gutter: 4.8ch;");
  });

  it("should place the ladder from the measured width and draw a leader when a label moves", () => {
    const width = 200;
    const previous = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      onResize: ResizeObserverCallback;
      constructor(onResize: ResizeObserverCallback) {
        this.onResize = onResize;
      }
      observe(el: Element) {
        Object.defineProperty(el, "clientWidth", { configurable: true, value: width });
        this.onResize([], this);
      }
      unobserve() {}
      disconnect() {}
    };
    const marks = ladderMarks(callOpen);
    const atMeasured = placeLadderLabels(marks, width).find((item) => item.key === "cost basis");
    const atFallback = placeLadderLabels(marks, LADDER_LAYOUT_WIDTH).find((item) => item.key === "cost basis");
    const { container } = render(<PriceStrip cycle={callOpen} />);
    const label = Array.from(container.querySelectorAll<HTMLElement>(".price-strip-labels span:not(.leader)")).find(
      (item) => item.textContent?.includes("cost basis"),
    );

    expect(atMeasured).toBeDefined();
    expect(atFallback).toBeDefined();
    expect(atMeasured?.center).not.toBeCloseTo(atFallback?.center ?? 0, 2);
    expect(Number.parseFloat(label?.style.left ?? "")).toBeCloseTo((atMeasured?.center ?? 0) * 100, 5);
    expect(container.querySelector(".leader")).not.toBeNull();
    globalThis.ResizeObserver = previous;
  });

  it("should show the longest History label in full", () => {
    expect(longestOutcome).toBe("Would have hit a cutoff first");
    render(
      <RateChart title="Share of scan candidates followed to expiry" rows={[{ label: longestOutcome, rate: 0.078 }]} />,
    );

    const label = screen.getByText(longestOutcome);
    expect(label.tagName).toBe("SPAN");
    expect(label.closest("svg")).toBeNull();
    expect(label.textContent).toBe(longestOutcome);
    const style = getComputedStyle(label);
    expect(style.overflow).toBe("visible");
    expect(style.textOverflow).not.toBe("ellipsis");
    expect(style.clipPath).toBe("none");
  });

  it("should name a price ladder and list its marks", () => {
    render(<PriceStrip cycle={putOpen} />);

    const chart = screen.getByRole("img", { name: /Price ladder for GLBX/ });
    expect(chart.querySelector("title")).toHaveTextContent("Price ladder for GLBX");
    const list = screen.getByRole("list");
    expect(within(list).getByText(/breakeven/)).toBeInTheDocument();
    expect(within(list).getByText(/put strike/)).toBeInTheDocument();
    expect(within(list).getByText(/now/)).toBeInTheDocument();
  });

  it("should name a sparkline and spell its readings", () => {
    render(<Sparkline values={[1, null, 3]} label="GLBX: 90 daily closes" />);

    const chart = screen.getByRole("img", { name: "GLBX: 90 daily closes" });
    expect(chart.querySelector("title")).toHaveTextContent("GLBX: 90 daily closes");
    expect(screen.getByText("1, missing, 3")).toBeInTheDocument();
  });
});
