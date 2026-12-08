// Wireframe is the theme the page ships with. Terminal matches the futures dashboard's Terminal palette.
// One localStorage key, and a storage event so every tab of this origin follows the same choice.
// reference: D-19, the wheel's decision, recorded in its ARCHITECTURE.md (above)

export const THEME_STORAGE_KEY = "wheel-strategy-dashboard.theme";

export const THEMES = ["wireframe", "terminal"] as const;

export type ThemeId = (typeof THEMES)[number];

export const DEFAULT_THEME: ThemeId = "wireframe";

export function isTheme(value: string | null): value is ThemeId {
  return value === "wireframe" || value === "terminal";
}

let theme: ThemeId = readStored();
const listeners = new Set<() => void>();

function readStored(): ThemeId {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(value) ? value : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

function writeStored(value: ThemeId): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, value);
  } catch {
    // A browser that blocks storage still shows the choice on this page.
  }
}

/** Puts the theme on the document before paint can show the other one. */
export function applyTheme(value: ThemeId): void {
  const root = document.documentElement;
  root.dataset.theme = value;
  root.style.colorScheme = value === "terminal" ? "dark" : "light";
}

function publish(next: ThemeId, persist: boolean): void {
  theme = next;
  if (persist) {
    writeStored(next);
  }
  applyTheme(next);
  for (const listener of listeners) {
    listener();
  }
}

/** The theme this page is showing. */
export function getTheme(): ThemeId {
  return theme;
}

/** Stores the choice and shows it. */
export function setTheme(next: ThemeId): void {
  publish(next, true);
}

/** Notifies when the theme changes, including a write from another tab. */
export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

if (typeof window !== "undefined") {
  applyTheme(theme);
  // Other tabs of this origin. This tab does not receive the event for its own write.
  window.addEventListener("storage", (event) => {
    // clear() in another tab sends a null key. An unknown value falls back to Wireframe.
    if (event.key !== null && event.key !== THEME_STORAGE_KEY) {
      return;
    }
    publish(event.key === null || !isTheme(event.newValue) ? DEFAULT_THEME : event.newValue, false);
  });
}
