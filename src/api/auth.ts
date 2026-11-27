// Request auth — goal-v3 §2.1: the bridge signs requests with a shared HMAC
// secret; unsigned requests and senders not in config.allowed_senders are
// rejected. Secrets live in a root-owned file, never in the repo (goal §11).

import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";

export const SIGNATURE_HEADER = "x-horizon-sig";
export const TIMESTAMP_HEADER = "x-horizon-ts";
export const SENDER_HEADER = "x-horizon-sender";

export interface AuthIdentity {
  sender: string;
}

export interface AuthResult {
  ok: boolean;
  reason?: string;
  identity?: AuthIdentity;
}

/** Canonical signature payload: method, path, timestamp, sender, sha256(body). */
export function canonicalPayload(
  method: string,
  urlPath: string,
  ts: number,
  sender: string,
  body: string,
): string {
  return [method.toUpperCase(), urlPath, String(ts), sender, createHash("sha256").update(body).digest("hex")].join(
    "\n",
  );
}

export function signRequest(
  secret: Buffer,
  method: string,
  urlPath: string,
  ts: number,
  sender: string,
  body: string,
): string {
  return createHmac("sha256", secret).update(canonicalPayload(method, urlPath, ts, sender, body)).digest("hex");
}

export interface VerifyOptions {
  secret: Buffer;
  method: string;
  urlPath: string;
  body: string;
  tsHeader: string | undefined;
  sigHeader: string | undefined;
  senderHeader: string | undefined;
  allowedSenders: string[];
  /** Clock skew tolerance in ms (replay protection). */
  maxSkewMs?: number;
  nowMs?: number;
}

export function verifyRequest(opts: VerifyOptions): AuthResult {
  const { secret, method, urlPath, body, tsHeader, sigHeader, senderHeader, allowedSenders } = opts;
  const now = opts.nowMs ?? Date.now();
  if (!tsHeader || !sigHeader || !senderHeader) {
    return { ok: false, reason: "unsigned request" };
  }
  if (!allowedSenders.includes(senderHeader)) {
    return { ok: false, reason: `sender not allowlisted: ${senderHeader}` };
  }
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts)) {
    return { ok: false, reason: "invalid timestamp" };
  }
  const skew = opts.maxSkewMs ?? 60_000;
  if (Math.abs(now - ts) > skew) {
    return { ok: false, reason: "timestamp outside skew window (replay?)" };
  }
  const expected = signRequest(secret, method, urlPath, ts, senderHeader, body);
  const a = Buffer.from(sigHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "signature mismatch" };
  }
  return { ok: true, identity: { sender: senderHeader } };
}

/** Load the shared HMAC secret from a file (created 0600 if missing so tests
 * and first-run bootstrap work; production runs root-owned via systemd). */
export function loadOrCreateSecret(file: string): Buffer {
  fs.mkdirSync(file.slice(0, file.lastIndexOf("/")) || ".", { recursive: true });
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, createHmac("sha256", `bootstrap-${Date.now()}-${Math.random()}`).digest("hex"), {
      mode: 0o600,
    });
  }
  return Buffer.from(fs.readFileSync(file, "utf8").trim(), "utf8");
}
