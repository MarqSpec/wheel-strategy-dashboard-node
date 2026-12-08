/// <reference types="node" />
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import indexHtml from "../index.html?raw";
import { DEFAULT_THEME, getTheme, setTheme, THEME_STORAGE_KEY } from "./theme.ts";

// jsdom does not resolve custom properties, so this applies the shipped CSS cascade for the badge and the
// placeholder: specificity, then source order. A later route rule that sets color to the light ink fails it.
// Vitest stubs a CSS import, so the sheets are read from disk.

const here = dirname(fileURLToPath(import.meta.url));
const css = ["index.css", "routes/Scanner.css", "routes/History.css", "routes/Backtest.css", "routes/Positions.css"]
  .map((name) => readFileSync(join(here, name), "utf8"))
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, "");

interface Element {
  tag: string;
  classes: string[];
  attrs: Record<string, string>;
  parent: Element | null;
}

interface Decl {
  prop: string;
  value: string;
  specificity: number;
  order: number;
}

function specificity(selector: string): number {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0;
  const classes = selector.match(/[.#[]/g)?.length ?? 0;
  const tags = selector.match(/(^|[\s>+~])[a-z]+/g)?.length ?? 0;
  return ids * 100 + classes * 10 + tags;
}

function matches(selector: string, element: Element): boolean {
  const parts = selector
    .trim()
    .split(/\s+/)
    .filter((part) => part !== "");
  const subject = parts[parts.length - 1];
  if (!subject || !partMatches(subject, element)) {
    return false;
  }
  let current = element.parent;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    let found = false;
    while (current) {
      if (partMatches(parts[i], current)) {
        found = true;
        current = current.parent;
        break;
      }
      current = current.parent;
    }
    if (!found) {
      return false;
    }
  }
  return true;
}

function partMatches(part: string, element: Element): boolean {
  if (part === ":root") {
    return element.tag === "html";
  }
  const tag = part.match(/^[a-z]+/)?.[0];
  if (tag && tag !== element.tag) {
    return false;
  }
  const id = part.match(/#([\w-]+)/)?.[1];
  if (id && element.attrs.id !== id) {
    return false;
  }
  const classes = part.match(/\.[\w-]+/g)?.map((name) => name.slice(1)) ?? [];
  if (classes.some((name) => !element.classes.includes(name))) {
    return false;
  }
  const attrs = [...part.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
  return attrs.every(([, name, value]) => element.attrs[name] === (value ?? element.attrs[name]));
}

function declarations(element: Element): Map<string, string> {
  const found: Decl[] = [];
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  rules.forEach((rule, order) => {
    const body = rule[2];
    for (const selector of rule[1].split(",")) {
      const trimmed = selector.trim();
      if (trimmed.startsWith("@") || trimmed.includes("::") || !matches(trimmed, element)) {
        continue;
      }
      for (const decl of body.split(";")) {
        const cut = decl.indexOf(":");
        if (cut < 0) {
          continue;
        }
        found.push({
          prop: decl.slice(0, cut).trim(),
          value: decl.slice(cut + 1).trim(),
          specificity: specificity(trimmed),
          order,
        });
      }
    }
  });
  found.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
  const props = new Map<string, string>();
  for (const decl of found) {
    props.set(decl.prop, decl.value);
  }
  return props;
}

function resolve(value: string, own: Map<string, string>, root: Map<string, string>): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    if (value.startsWith("var(", i)) {
      let depth = 1;
      let j = i + 4;
      for (; j < value.length && depth > 0; j += 1) {
        if (value[j] === "(") {
          depth += 1;
        } else if (value[j] === ")") {
          depth -= 1;
        }
      }
      const inner = value.slice(i + 4, j - 1);
      const comma = inner.indexOf(",");
      const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
      const fallback = comma < 0 ? undefined : inner.slice(comma + 1).trim();
      const next = own.get(name) ?? root.get(name) ?? fallback;
      if (!next) {
        throw new Error(`unresolved ${name}`);
      }
      out += resolve(next, own, root);
      i = j - 1;
    } else {
      out += value[i];
    }
  }
  return out.trim();
}

function badge(theme: string, route: string): { color: string; background: string } {
  const root: Element = { tag: "html", classes: [], attrs: { "data-theme": theme }, parent: null };
  const host: Element = { tag: "div", classes: [route], attrs: {}, parent: root };
  const chip: Element = { tag: "strong", classes: ["badge", "badge--simulated"], attrs: {}, parent: host };
  const rootProps = declarations(root);
  const chipProps = declarations(chip);
  return {
    color: resolve(chipProps.get("color") ?? "canvastext", chipProps, rootProps),
    background: resolve(
      chipProps.get("background") ?? chipProps.get("background-color") ?? "transparent",
      chipProps,
      rootProps,
    ),
  };
}

function placeholder(theme: string): { color: string; background: string } {
  const root: Element = { tag: "html", classes: [], attrs: { "data-theme": theme }, parent: null };
  const field: Element = { tag: "input", classes: [], attrs: {}, parent: root };
  const rootProps = declarations(root);
  const fieldProps = declarations(field);
  const pseudo = [...css.matchAll(/([^{}]*::placeholder)\s*\{([^{}]*)\}/g)];
  let color = "";
  for (const rule of pseudo) {
    if (rule[1].includes("input") || rule[1].trim().startsWith("::")) {
      const decl = rule[2].split(";").find((item) => item.trim().startsWith("color:"));
      if (decl) {
        color = decl.slice(decl.indexOf(":") + 1).trim();
      }
    }
  }
  return {
    color: resolve(color, fieldProps, rootProps),
    background: resolve(fieldProps.get("background") ?? rootProps.get("--paper") ?? "#ffffff", fieldProps, rootProps),
  };
}

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

function contrast(a: string, b: string): number {
  const left = luminance(a);
  const right = luminance(b);
  const [high, low] = left > right ? [left, right] : [right, left];
  return (high + 0.05) / (low + 0.05);
}

const routes = ["scanner", "history", "backtest", "positions"];

describe("theme contrast", () => {
  it.each(routes)("should keep the Terminal SIMULATED badge at 4.5:1 on %s", (route) => {
    const paint = badge("terminal", route);

    expect(paint.color.toLowerCase()).toBe("#1d1600");
    expect(paint.background.toLowerCase()).toBe("#f9a825");
    expect(contrast(paint.color, paint.background)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(routes)("should keep the Wireframe SIMULATED badge at 4.5:1 on %s", (route) => {
    const paint = badge("wireframe", route);

    expect(paint.color.toLowerCase()).toBe("#1f2328");
    expect(paint.background.toLowerCase()).toBe("#ffffff");
    expect(contrast(paint.color, paint.background)).toBeGreaterThanOrEqual(4.5);
  });

  it("should keep the Wireframe placeholder at 4.5:1", () => {
    const paint = placeholder("wireframe");

    expect(paint.color.toLowerCase()).toBe("#5c636b");
    expect(paint.background.toLowerCase()).toBe("#ffffff");
    expect(contrast(paint.color, paint.background)).toBeGreaterThanOrEqual(4.5);
  });

  it("should keep the Terminal placeholder at 4.5:1", () => {
    const paint = placeholder("terminal");

    expect(paint.color.toLowerCase()).toBe("#8b95a7");
    expect(paint.background.toLowerCase()).toBe("#11151d");
    expect(contrast(paint.color, paint.background)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("theme bootstrap", () => {
  function boot(storage: { getItem(key: string): string | null }): { theme: string; scheme: string } {
    const script = indexHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    if (!script) {
      throw new Error("index.html has no bootstrap script");
    }
    const root = { dataset: {} as { theme?: string }, style: { colorScheme: "" } };
    const run = new Function("document", "localStorage", script);
    run({ documentElement: root }, storage);
    return { theme: root.dataset.theme ?? "", scheme: root.style.colorScheme };
  }

  it("should stay on Wireframe when storage throws", () => {
    expect(
      boot({
        getItem() {
          throw new Error("blocked");
        },
      }),
    ).toEqual({ theme: "wireframe", scheme: "light" });
  });

  it("should stay on Wireframe when the stored value is not a theme", () => {
    expect(boot({ getItem: () => "neon" })).toEqual({ theme: "wireframe", scheme: "light" });
  });

  it("should apply a stored Terminal choice", () => {
    expect(
      boot({
        getItem: (key) => (key === "wheel-strategy-dashboard.theme" ? "terminal" : null),
      }),
    ).toEqual({ theme: "terminal", scheme: "dark" });
  });
});

describe("theme storage", () => {
  it("should fall back to Wireframe when another tab clears storage", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "terminal");
    setTheme("terminal");
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));

    expect(getTheme()).toBe(DEFAULT_THEME);
    expect(document.documentElement.dataset.theme).toBe("wireframe");
  });
});
