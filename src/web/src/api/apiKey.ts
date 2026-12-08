// One API key for every tab, under a single localStorage key (D-17). The server decides whether a key is
// required: this page tries without one, and asks only after a 401. A stored key the server rejects is tried
// once more with no key, the way the futures dashboard does, so a keyless API still opens.

export const API_KEY_STORAGE_KEY = "wheel-strategy-dashboard.api-key";

let apiKey: string | null = readStored();
const listeners = new Set<() => void>();

function readStored(): string | null {
  try {
    const value = localStorage.getItem(API_KEY_STORAGE_KEY);
    return value !== null && value.trim() !== "" ? value.trim() : null;
  } catch {
    return null;
  }
}

function writeStored(value: string | null): void {
  try {
    if (value === null) {
      localStorage.removeItem(API_KEY_STORAGE_KEY);
    } else {
      localStorage.setItem(API_KEY_STORAGE_KEY, value);
    }
  } catch {
    // A browser that blocks storage still keeps the key for this page.
  }
}

function publish(next: string | null, persist: boolean): void {
  apiKey = next;
  if (persist) {
    writeStored(next);
  }
  for (const listener of listeners) {
    listener();
  }
}

/** The key every tab presents, or null when none is stored. */
export function getApiKey(): string | null {
  return apiKey;
}

/** Remembers the key for every tab, under the one storage key. Null forgets it. */
export function setApiKey(key: string | null): void {
  publish(key?.trim() ? key.trim() : null, true);
}

/** True when a key is stored. */
export function hasApiKey(): boolean {
  return apiKey !== null;
}

/** Forgets the stored key. A 401 retry uses this; a 403 does not. */
export function clearApiKey(): void {
  publish(null, true);
}

/**
 * The mark of a key the viewer just submitted from the form: the request it is passed to shows a 401 as that
 * rejection instead of retrying without the key. It is taken once, by the first request given it, and by no other:
 * a poll or another tab's read that is not given it cannot take it, as one could take the old page-wide mark.
 */
export class KeySubmit {
  private taken = false;

  /** True the first time only. */
  take(): boolean {
    if (this.taken) {
      return false;
    }
    this.taken = true;
    return true;
  }
}

/** Remembers the key the viewer submitted, and returns the mark for the request that checks it; null for a blank key. */
export function submitApiKey(key: string | null): KeySubmit | null {
  setApiKey(key);
  return apiKey === null ? null : new KeySubmit();
}

/**
 * Carries a route's submit mark from its action, which makes no request, to its loader's next run, which passes it
 * to its first request. Each route keeps its own, so a mark given on one tab is never taken by another's loader.
 */
export interface KeySubmitHandoff {
  give(mark: KeySubmit | null): void;
  take(): KeySubmit | undefined;
}

export function keySubmitHandoff(): KeySubmitHandoff {
  let held: KeySubmit | undefined;
  return {
    give(mark) {
      held = mark ?? undefined;
    },
    take() {
      const mark = held;
      held = undefined;
      return mark;
    },
  };
}

/** Notifies when the stored key changes. */
export function subscribeApiKey(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

if (typeof window !== "undefined") {
  // Other tabs of this origin. This tab does not receive the event for its own write.
  window.addEventListener("storage", (event) => {
    // clear() in another tab sends a null key and forgets the stored key.
    if (event.key !== null && event.key !== API_KEY_STORAGE_KEY) {
      return;
    }
    publish(event.key !== null && event.newValue?.trim() ? event.newValue.trim() : null, false);
  });
}
