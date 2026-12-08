import { beforeEach, describe, expect, it } from "vitest";

import indexHtml from "../index.html?raw";
import { DEFAULT_THEME, getTheme, setTheme, THEME_STORAGE_KEY } from "./theme.ts";

describe("theme", () => {
  beforeEach(() => {
    localStorage.clear();
    setTheme(DEFAULT_THEME);
  });

  it("should default to the wireframe theme", () => {
    expect(getTheme()).toBe("wireframe");
    expect(document.documentElement.dataset.theme).toBe("wireframe");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("wireframe");
  });

  it("should keep the choice in localStorage and on the document", () => {
    setTheme("terminal");

    expect(getTheme()).toBe("terminal");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("terminal");
    expect(document.documentElement.dataset.theme).toBe("terminal");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("should apply another tab's write of the same key", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "terminal");
    window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "terminal" }));

    expect(getTheme()).toBe("terminal");
    expect(document.documentElement.dataset.theme).toBe("terminal");
  });

  it("should ignore a storage write for a different key", () => {
    window.dispatchEvent(new StorageEvent("storage", { key: "other", newValue: "terminal" }));

    expect(getTheme()).toBe("wireframe");
  });

  it("should fall back to wireframe when another tab stores an unknown value", () => {
    setTheme("terminal");
    window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "neon" }));

    expect(getTheme()).toBe("wireframe");
    expect(document.documentElement.dataset.theme).toBe("wireframe");
  });

  it("should set the theme from storage before the app module loads", () => {
    const boot = indexHtml.indexOf(THEME_STORAGE_KEY);
    const app = indexHtml.indexOf("/src/main.tsx");

    expect(boot).toBeGreaterThan(-1);
    expect(boot).toBeLessThan(app);
    expect(indexHtml).toContain("dataset.theme");
    expect(indexHtml).toContain('stored === "terminal" || stored === "wireframe"');
  });
});
