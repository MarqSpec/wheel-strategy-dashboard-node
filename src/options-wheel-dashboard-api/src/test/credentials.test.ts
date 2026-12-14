import { describe, expect, it } from "vitest";

import { syntheticAlpacaKeyId, syntheticAlpacaSecret, syntheticCredential, testApiKey } from "./credentials.js";

describe("syntheticCredential", () => {
  it("should join its parts with a hyphen", () => {
    expect(syntheticCredential("a", "b", "c")).toBe("a-b-c");
    expect(testApiKey).toBe(["test", "key"].join("-"));
  });
});

describe("syntheticAlpacaKeyId", () => {
  it("should be an Alpaca-shaped key ID ending in its serial when given a serial", () => {
    const id = syntheticAlpacaKeyId("0007");

    expect(id).toMatch(/^PK[A-Z]{14}0007$/);
    expect(id).toHaveLength(20);
    expect(syntheticAlpacaKeyId("0008")).not.toBe(id);
  });
});

describe("syntheticAlpacaSecret", () => {
  it("should end in its serial and differ from the key ID when given a serial", () => {
    const secret = syntheticAlpacaSecret("0007");

    expect(secret).toMatch(/^synthetic-secret-never-real-0007$/);
    expect(secret).not.toBe(syntheticAlpacaKeyId("0007"));
    expect(syntheticAlpacaSecret("0008")).not.toBe(secret);
  });
});
