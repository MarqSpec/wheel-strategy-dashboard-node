import { http, HttpResponse } from "msw";
import { type ActionFunctionArgs, type LoaderFunctionArgs, RouterContextProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { getScan } from "../api/scanner.ts";
import { syntheticKey } from "../test/credentials.ts";
import { server } from "../test/server.ts";
import { scannerAction, scannerLoader } from "./scannerData.ts";

// A key submitted from the form marks the next run of the same tab's loader, which checks it: a read that runs in
// between, such as the Scanner action's poll of a running scan, cannot take the mark, so the loader still shows the
// submitted key's rejection instead of retrying without it and forgetting it.

const KEY = syntheticKey("test", 20);

function keyForm(): Request {
  const body = new FormData();
  body.set("intent", "api-key");
  body.set("apiKey", KEY);
  return new Request("http://localhost/scanner", { method: "POST", body });
}

// An API that requires a key and refuses this one: every read is 401, with the key and without it.
function refusingEveryKey(): { latest: Array<string | null> } {
  const seen = { latest: [] as Array<string | null> };
  const refused = () => new HttpResponse(null, { status: 401 });
  server.use(
    http.get("/api/scanner/runs/7", refused),
    http.get("/api/scanner/runs/latest", ({ request }) => {
      seen.latest.push(request.headers.get("X-Api-Key"));
      return refused();
    }),
    http.get("/api/scanner/schedule", refused),
    http.get("/api/rules/", refused),
  );
  return seen;
}

function args(request: Request): LoaderFunctionArgs & ActionFunctionArgs {
  return {
    request,
    params: {},
    context: new RouterContextProvider(),
    url: new URL(request.url),
    pattern: "/scanner",
  };
}

describe("a submitted key", () => {
  it("should be checked by the loader's next run when a poll runs first", async () => {
    const seen = refusingEveryKey();
    await scannerAction(args(keyForm()));

    await expect(getScan(7)).rejects.toMatchObject({ category: "Unauthorized" });
    const data = await scannerLoader(args(new Request("http://localhost/scanner")));

    expect(data).toEqual({ kind: "needs-key", message: "Unauthorized: enter a valid API key." });
    expect(seen.latest, "the loader's first read is not retried without the submitted key").toEqual([KEY]);
  });

  it("should not mark the loader's run after next", async () => {
    const seen = refusingEveryKey();
    await scannerAction(args(keyForm()));
    const loader = () => scannerLoader(args(new Request("http://localhost/scanner")));

    await loader();
    await loader();

    expect(seen.latest).toEqual([KEY, KEY, null]);
  });
});
