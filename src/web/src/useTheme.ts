import { useSyncExternalStore } from "react";

import { getTheme, setTheme, subscribeTheme, type ThemeId } from "./theme.ts";

/** The theme every tab shares, and the call that switches it. */
export function useTheme(): { theme: ThemeId; setTheme: (theme: ThemeId) => void } {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, (): ThemeId => "wireframe");
  return { theme, setTheme };
}
