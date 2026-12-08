import { createContext } from "react";

export interface FreshnessLine {
  badges: readonly string[];
  text: string;
}

export const SetFreshness = createContext<((line: FreshnessLine | null) => void) | null>(null);
