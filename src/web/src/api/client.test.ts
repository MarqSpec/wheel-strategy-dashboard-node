import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { syntheticKey } from "../test/credentials.ts";
import { server } from "../test/server.ts";
import { submitApiKey } from "./apiKey.ts";
import { ApiError, hasApiKey, request, setApiKey } from "./client.ts";

const Body = z.object({ ok: z.boolean() });

describe("request", () => {
  it("should retry a read when the API fails transiently", async () => {
    let calls = 0;
    server.use(
      http.get("/api/thing", () => {
        calls++;
        return calls === 1 ? new HttpResponse(null, { status: 503 }) : HttpResponse.json({ ok: true });
      }),
    );

    await expect(request("GET", "/api/thing", Body)).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it("should send a write once when the API fails transiently", async () => {
    let calls = 0;
    server.use(
      http.post("/api/thing", () => {
        calls++;
        return new HttpResponse(null, { status: 503 });
      }),
    );

    await expect(request("POST", "/api/thing", Body, {})).rejects.toMatchObject({ category: "Transient" });
    expect(calls).toBe(1);
  });

  it("should carry the problem's field errors when the API refuses a request", async () => {
    server.use(
      http.post("/api/thing", () =>
        HttpResponse.json({ title: "Validation", errors: { strike: ["Enter the strike."] } }, { status: 400 }),
      ),
    );

    const error = await request("POST", "/api/thing", Body, {}).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ category: "Validation", fieldErrors: { strike: ["Enter the strike."] } });
  });

  it("should retry once without a stored key when that key is rejected", async () => {
    const stored = syntheticKey("stored", 16);
    setApiKey(stored);
    const seen: Array<string | null> = [];
    server.use(
      http.get("/api/thing", ({ request }) => {
        const key = request.headers.get("X-Api-Key");
        seen.push(key);
        return key === null ? HttpResponse.json({ ok: true }) : new HttpResponse(null, { status: 401 });
      }),
    );

    await expect(request("GET", "/api/thing", Body)).resolves.toEqual({ ok: true });
    expect(seen).toEqual([stored, null]);
    expect(hasApiKey()).toBe(false);
  });

  it("should not retry a key the viewer just submitted", async () => {
    const submit = submitApiKey(syntheticKey("stored", 16)) ?? undefined;
    let calls = 0;
    server.use(
      http.get("/api/thing", () => {
        calls += 1;
        return new HttpResponse(null, { status: 401 });
      }),
    );

    await expect(request("GET", "/api/thing", Body, undefined, undefined, submit)).rejects.toMatchObject({
      category: "Unauthorized",
    });
    expect(calls).toBe(1);
    expect(hasApiKey()).toBe(true);
  });

  // A KeySubmit applies only to the request it is passed to: a poll that runs first, without one, retries without the
  // key as any read does, and the request given the KeySubmit still shows the rejection.
  it("should apply the KeySubmit only to its own request when a poll runs first", async () => {
    const submit = submitApiKey(syntheticKey("stored", 16)) ?? undefined;
    const calls = { poll: 0, submitted: 0 };
    server.use(
      http.get("/api/poll", () => {
        calls.poll += 1;
        return new HttpResponse(null, { status: 401 });
      }),
      http.get("/api/thing", () => {
        calls.submitted += 1;
        return new HttpResponse(null, { status: 401 });
      }),
    );

    await expect(request("GET", "/api/poll", Body)).rejects.toMatchObject({ category: "Unauthorized" });
    await expect(request("GET", "/api/thing", Body, undefined, undefined, submit)).rejects.toMatchObject({
      category: "Unauthorized",
    });

    expect(calls).toEqual({ poll: 2, submitted: 1 });
    expect(hasApiKey()).toBe(true);
  });

  it("should use a KeySubmit once", async () => {
    const submit = submitApiKey(syntheticKey("stored", 16)) ?? undefined;
    let calls = 0;
    server.use(
      http.get("/api/thing", () => {
        calls += 1;
        return new HttpResponse(null, { status: 401 });
      }),
    );

    await expect(request("GET", "/api/thing", Body, undefined, undefined, submit)).rejects.toThrow();
    await expect(request("GET", "/api/thing", Body, undefined, undefined, submit)).rejects.toThrow();

    expect(calls).toBe(3);
  });

  it("should return no KeySubmit for a blank key", () => {
    expect(submitApiKey("   ")).toBeNull();
    expect(hasApiKey()).toBe(false);
  });

  it("should keep a stored key when the keyless retry is also refused", async () => {
    const stored = syntheticKey("stored", 16);
    setApiKey(stored);
    server.use(http.get("/api/thing", () => new HttpResponse(null, { status: 401 })));

    await expect(request("GET", "/api/thing", Body)).rejects.toMatchObject({ category: "Unauthorized" });
    expect(hasApiKey()).toBe(true);
  });

  it("should keep the stored key when the API answers 403", async () => {
    const stored = syntheticKey("stored", 16);
    setApiKey(stored);
    server.use(
      http.get("/api/thing", () =>
        HttpResponse.json({ detail: "Forbidden: a keyless write needs the X-Correlation-Id header." }, { status: 403 }),
      ),
    );

    await expect(request("GET", "/api/thing", Body)).rejects.toMatchObject({
      category: "Forbidden",
      message: "Forbidden: a keyless write needs the X-Correlation-Id header.",
    });
    expect(hasApiKey()).toBe(true);
  });

  it("should report an Error when the answer is not the shape the page reads", async () => {
    server.use(http.get("/api/thing", () => HttpResponse.json({ ok: "yes" })));

    await expect(request("GET", "/api/thing", Body)).rejects.toMatchObject({ category: "Error" });
  });
});
