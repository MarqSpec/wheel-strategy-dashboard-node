import { describe, expect, it } from "vitest";

import { API_KEY_STORAGE_KEY, getApiKey, setApiKey } from "./apiKey.ts";

const KEY = "synthetic-shared-key-0123456789abcdef01";

describe("apiKey", () => {
  it("should keep one key in localStorage for every reader", () => {
    setApiKey(`  ${KEY}  `);

    expect(getApiKey()).toBe(KEY);
    expect(localStorage.getItem(API_KEY_STORAGE_KEY)).toBe(KEY);

    setApiKey(null);
    expect(getApiKey()).toBeNull();
    expect(localStorage.getItem(API_KEY_STORAGE_KEY)).toBeNull();
  });

  it("should apply another tab's write of the same key", () => {
    localStorage.setItem(API_KEY_STORAGE_KEY, KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: API_KEY_STORAGE_KEY, newValue: KEY }));

    expect(getApiKey()).toBe(KEY);
  });

  it("should forget the key when another tab clears storage", () => {
    setApiKey(KEY);
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));

    expect(getApiKey()).toBeNull();
  });
});
