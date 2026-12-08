// Ladder label placement. jsdom has no CSS, so the collision check lives here and is unit-tested with a
// character width. The page passes the measured strip width; 360 is only the fallback before that measure.

/** 12px monospace, about 7.2px a character. */
export const LADDER_CHAR_PX = 7.2;

/** Fallback width used only before the strip has been measured. Placement then uses that measured width. */
export const LADDER_LAYOUT_WIDTH = 360;

const GAP = 8;

export interface LadderMark {
  key: string;
  text: string;
  /** Centre as a fraction of the strip, 0 to 1. */
  center: number;
}

export interface PlacedLadderLabel {
  key: string;
  text: string;
  /** Centre as a fraction of the strip, nudged in so the text stays inside it. */
  center: number;
  /** 0 is the top row. */
  row: number;
}

/** Pixel width of a ladder label. */
export function ladderLabelWidth(text: string, charPx = LADDER_CHAR_PX): number {
  return text.length * charPx;
}

/** True when two label boxes are closer than the gap, from either side. */
export function labelsCrowd(left: number, right: number, otherLeft: number, otherRight: number, gap = GAP): boolean {
  return left < otherRight + gap && right > otherLeft - gap;
}

/**
 * Puts each label on the first row where its box does not meet another, and shifts a centre that would
 * otherwise run off the strip. Marks are taken left to right.
 */
export function placeLadderLabels(
  marks: readonly LadderMark[],
  width: number,
  charPx = LADDER_CHAR_PX,
): PlacedLadderLabel[] {
  const occupied: { row: number; left: number; right: number }[] = [];
  const placed: PlacedLadderLabel[] = [];
  const ordered = [...marks].sort((a, b) => a.center - b.center);
  for (const mark of ordered) {
    const box = ladderLabelWidth(mark.text, charPx);
    const half = box / 2;
    const centerPx = Math.min(Math.max(mark.center * width, half), Math.max(half, width - half));
    const left = centerPx - half;
    const right = centerPx + half;
    let row = 0;
    while (occupied.some((item) => item.row === row && labelsCrowd(left, right, item.left, item.right))) {
      row += 1;
    }
    occupied.push({ row, left, right });
    placed.push({ key: mark.key, text: mark.text, center: centerPx / width, row });
  }
  return placed;
}
