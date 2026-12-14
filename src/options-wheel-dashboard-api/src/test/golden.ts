import { readFileSync } from "node:fs";

// The golden fixtures and long digit strings in the tests write every run of ten or more digits in groups of three
// joined by `_` (`0.166_666_666_666_7`), from the left after a `.` and from the right otherwise, so the public copy
// holds no run a scanner reads as a card or phone number. Removing each `_` between two digits gives the text back.

/** Removes each `_` that stands between two ASCII digits, and nothing else. */
export function ungroupDigits(text: string): string {
  return text.replace(/(?<=[0-9])_(?=[0-9])/g, "");
}

/** Reads a golden fixture beside the test: its text with the digit groups joined, then parsed as JSON. */
export function readGolden(url: URL): unknown {
  return JSON.parse(ungroupDigits(readFileSync(url, "utf8")));
}
