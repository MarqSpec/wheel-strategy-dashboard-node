import { describe, expect, it } from "vitest";

import {
  LADDER_CHAR_PX,
  LADDER_LAYOUT_WIDTH,
  labelsCrowd,
  placeLadderLabels,
  type PlacedLadderLabel,
} from "./priceLadder.ts";

function at(placed: readonly PlacedLadderLabel[], key: string): PlacedLadderLabel {
  const found = placed.find((item) => item.key === key);
  if (!found) {
    throw new Error(`missing ${key}`);
  }
  return found;
}

describe("price ladder labels", () => {
  it("should treat a few pixels of clearance on either side as a crowd", () => {
    expect(labelsCrowd(0, 10, 14, 24)).toBe(true);
    expect(labelsCrowd(14, 24, 0, 10)).toBe(true);
    expect(labelsCrowd(0, 10, 20, 30)).toBe(false);
    expect(labelsCrowd(20, 30, 0, 10)).toBe(false);
  });

  it("should stack four labels that share one centre on four lanes", () => {
    const placed = placeLadderLabels(
      ["a", "b", "c", "d"].map((key) => ({ key, text: "now 110.00", center: 0.5 })),
      LADDER_LAYOUT_WIDTH,
    );

    expect(placed.map((item) => item.row)).toEqual([0, 1, 2, 3]);
    expect(placed.every((item) => item.center === 0.5)).toBe(true);
  });

  it("should move a label that is only a few pixels clear onto the next lane", () => {
    // At 7.2px a character these boxes are 4.4px apart, inside the 8px gap and not touching.
    const placed = placeLadderLabels(
      [
        { key: "left", text: "xxxx", center: 50 / LADDER_LAYOUT_WIDTH },
        { key: "right", text: "xxxx", center: 83.2 / LADDER_LAYOUT_WIDTH },
      ],
      LADDER_LAYOUT_WIDTH,
    );

    expect(at(placed, "left")).toMatchObject({ row: 0, center: 50 / LADDER_LAYOUT_WIDTH });
    expect(at(placed, "right").row).toBe(1);
  });

  it("should leave a wide gap on one lane and still separate a label that approaches from the left", () => {
    const placed = placeLadderLabels(
      [
        { key: "far", text: "ab", center: 300 / LADDER_LAYOUT_WIDTH },
        { key: "near", text: "ab", center: 40 / LADDER_LAYOUT_WIDTH },
        { key: "into", text: "ab", center: 20 / LADDER_LAYOUT_WIDTH },
      ],
      LADDER_LAYOUT_WIDTH,
    );

    // Sorted, "into" and "near" crowd each other; "far" stays on the first lane.
    expect(at(placed, "into").row).toBe(0);
    expect(at(placed, "near").row).toBe(1);
    expect(at(placed, "far")).toMatchObject({ row: 0, center: 300 / LADDER_LAYOUT_WIDTH });
  });

  it("should clamp a label at either end back inside the strip", () => {
    const text = "cost basis 105.31";
    const half = (text.length * LADDER_CHAR_PX) / 2;
    const placed = placeLadderLabels(
      [
        { key: "start", text, center: 0 },
        { key: "end", text, center: 1 },
      ],
      LADDER_LAYOUT_WIDTH,
    );

    expect(at(placed, "start").center).toBeCloseTo(half / LADDER_LAYOUT_WIDTH, 5);
    expect(at(placed, "end").center).toBeCloseTo((LADDER_LAYOUT_WIDTH - half) / LADDER_LAYOUT_WIDTH, 5);
    expect(at(placed, "start").row).toBe(0);
    expect(at(placed, "end").row).toBe(0);
  });

  it("should place unsorted close levels as if they had arrived from the left", () => {
    const placed = placeLadderLabels(
      [
        { key: "call", text: "call", center: 0.62 },
        { key: "now", text: "now", center: 0.52 },
        { key: "assigned", text: "assigned", center: 0.45 },
      ],
      LADDER_LAYOUT_WIDTH,
    );

    expect(placed.map((item) => item.key)).toEqual(["assigned", "now", "call"]);
    expect(at(placed, "assigned").row).toBe(0);
    expect(at(placed, "now").row).toBe(1);
    expect(at(placed, "call").row).toBe(0);
  });
});
