import { useState, type ReactNode } from "react";

import { freshnessClass } from "./freshnessClass.ts";
import { SetFreshness, type FreshnessLine } from "./shellFreshnessContext.ts";

export function FreshnessState({ children }: { children: (line: FreshnessLine | null) => ReactNode }) {
  const [line, setLine] = useState<FreshnessLine | null>(null);
  return <SetFreshness.Provider value={setLine}>{children(line)}</SetFreshness.Provider>;
}

export function FreshnessLineView({ line }: { line: FreshnessLine | null }) {
  if (line === null) {
    return null;
  }
  return (
    <p className="freshness">
      {line.badges.map((badge) => (
        <span key={badge}>
          <strong className={freshnessClass(badge)}>{badge.toUpperCase()}</strong>{" "}
        </span>
      ))}
      {line.text}
    </p>
  );
}
