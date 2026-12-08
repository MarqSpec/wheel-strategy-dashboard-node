import { useCallback, useSyncExternalStore } from "react";

import { getApiKey, setApiKey, subscribeApiKey } from "./apiKey.ts";

/** The one key every tab shares, and the call that replaces or forgets it. */
export function useApiKey(): { key: string | null; setKey: (key: string | null) => void } {
  const key = useSyncExternalStore(subscribeApiKey, getApiKey, () => null);
  const setKey = useCallback((next: string | null) => {
    setApiKey(next);
  }, []);
  return { key, setKey };
}
