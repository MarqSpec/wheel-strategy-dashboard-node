import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterAll, afterEach, beforeAll } from "vitest";

import { setApiKey } from "../api/client.ts";
import { server } from "./server.ts";

// jsdom has no ResizeObserver. The ladder measures its strip with one and falls back when the width is 0.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// Every test runs against MSW at the fetch boundary; a request no handler answers fails the test.
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  server.resetHandlers();
  setApiKey(null);
});
afterAll(() => server.close());
