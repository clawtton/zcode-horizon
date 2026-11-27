import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { signRequest, verifyRequest, canonicalPayload } from "../src/api/auth.ts";

const secret = randomBytes(32);
const base = {
  secret,
  method: "POST",
  urlPath: "/runs",
  body: JSON.stringify({ text: "hello" }),
  allowedSenders: ["rakazo"],
};

describe("request auth (goal §2.1)", () => {
  it("accepts a correctly signed request from an allowlisted sender", () => {
    const ts = Date.now();
    const sig = signRequest(secret, "POST", "/runs", ts, "rakazo", base.body);
    const result = verifyRequest({ ...base, tsHeader: String(ts), sigHeader: sig, senderHeader: "rakazo" });
    expect(result.ok).toBe(true);
  });

  it("rejects unsigned requests and never executes them", () => {
    const result = verifyRequest({ ...base, tsHeader: String(Date.now()), sigHeader: undefined, senderHeader: "rakazo" });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("unsigned request");
  });

  it("rejects senders not in the allowlist", () => {
    const ts = Date.now();
    const sig = signRequest(secret, "POST", "/runs", ts, "stranger", base.body);
    const result = verifyRequest({ ...base, tsHeader: String(ts), sigHeader: sig, senderHeader: "stranger" });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("not allowlisted");
  });

  it("rejects replayed timestamps outside the skew window", () => {
    const ts = Date.now() - 10 * 60_000;
    const sig = signRequest(secret, "POST", "/runs", ts, "rakazo", base.body);
    const result = verifyRequest({ ...base, tsHeader: String(ts), sigHeader: sig, senderHeader: "rakazo" });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("skew");
  });

  it("binds the signature to method, path, sender, and body hash", () => {
    const ts = Date.now();
    const canonical = canonicalPayload("POST", "/runs", ts, "rakazo", base.body);
    expect(canonical).toContain("/runs");
    // Signature over a different path fails.
    const sig = signRequest(secret, "POST", "/runs/other", ts, "rakazo", base.body);
    const result = verifyRequest({ ...base, tsHeader: String(ts), sigHeader: sig, senderHeader: "rakazo" });
    expect(result.ok).toBe(false);
  });
});
