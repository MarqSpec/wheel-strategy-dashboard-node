import { useContext, useLayoutEffect, type ReactNode } from "react";

import { freshnessClass } from "./freshnessClass.ts";
import { SetFreshness } from "./shellFreshnessContext.ts";

/** Publishes the active tab's freshness. Returns the line when this tab is not inside the shell. */
export function useShellFreshness(badges: readonly string[], text: string | null): ReactNode {
  const set = useContext(SetFreshness);
  const badgeKey = badges.join("|");
  useLayoutEffect(() => {
    if (set === null) {
      return;
    }
    if (text === null) {
      set(null);
      return () => set(null);
    }
    set({ badges: badgeKey === "" ? [] : badgeKey.split("|"), text });
    return () => set(null);
  }, [set, badgeKey, text]);
  if (set !== null || text === null) {
    return null;
  }
  return (
    <p className="freshness">
      {badges.map((badge) => (
        <span key={badge}>
          <strong className={freshnessClass(badge)}>{badge.toUpperCase()}</strong>{" "}
        </span>
      ))}
      {text}
    </p>
  );
}
