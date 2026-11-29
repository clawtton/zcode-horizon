// Test helpers: sandbox roots with the shipped config, mock adapters, and a
// signed-HTTP client for the API tests.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHmac, createHash, randomBytes } from "node:crypto";
import { LOCAL_CONFIG_FILE, makeTestConfig, type Config } from "../src/config.ts";

/** Files under config/ and autonomy/ that a deployment writes at runtime. They are
 * not shipped, so a sandbox — "a clean checkout with only config and secrets
 * present" (gate 3) — must never inherit them. */
const NOT_SHIPPED = new Set([LOCAL_CONFIG_FILE, "usage-ledger.jsonl"]);

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

export async function makeSandboxRoot(
  overrides: { senders?: string[]; pathScopes?: string[] } = {},
): Promise<{ root: string; cfg: Config; secret: Buffer }> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "horizon-test-"));
  // Copy shipped config + autonomy so thresholds keep their sourced defaults.
  // A developer's deployment override and live ledger are not shipped: they must
  // never leak a live mode, a host path or real spend into a test sandbox.
  await copyShippedDir(path.join(PROJECT_ROOT, "config"), path.join(root, "config"));
  await copyShippedDir(path.join(PROJECT_ROOT, "autonomy"), path.join(root, "autonomy"));
  // Allowlist: tests sign with this sender; scopes confined to the sandbox.
  const cfg = makeTestConfig(root);
  cfg.horizon.allowed_senders = overrides.senders ?? ["test-sender"];
  cfg.horizon.envelope.path_scopes = overrides.pathScopes ?? [root];
  // The server reads the key file as UTF-8 text (loadOrCreateSecret); tests
  // must sign with exactly the same bytes.
  const secretText = randomBytes(32).toString("hex");
  fs.mkdirSync(path.join(root, "secrets"), { recursive: true });
  fs.writeFileSync(path.join(root, "secrets/hmac.key"), secretText);
  const secret = Buffer.from(secretText, "utf8");
  return { root, cfg, secret };
}

/** Copy a directory tree as a clean checkout would have it: files a deployment
 * writes at runtime are left behind on purpose. */
export async function copyShippedDir(from: string, to: string): Promise<void> {
  await fsp.mkdir(to, { recursive: true });
  for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
    if (NOT_SHIPPED.has(entry.name)) continue;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) await copyShippedDir(src, dst);
    else await fsp.copyFile(src, dst);
  }
}

/** Synchronous twin of copyShippedDir. */
export function copyShippedDirSync(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (NOT_SHIPPED.has(entry.name)) continue;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyShippedDirSync(src, dst);
    else fs.copyFileSync(src, dst);
  }
}

export function signBody(secret: Buffer, method: string, urlPath: string, sender: string, body: string): Record<string, string> {
  const ts = Date.now();
  const payload = [method.toUpperCase(), urlPath, String(ts), sender, createHash("sha256").update(body).digest("hex")].join("\n");
  const sig = createHmac("sha256", secret).update(payload).digest("hex");
  return { "x-horizon-sender": sender, "x-horizon-ts": String(ts), "x-horizon-sig": sig };
}
