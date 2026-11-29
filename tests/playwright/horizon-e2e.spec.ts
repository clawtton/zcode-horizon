// Playwright e2e suite — the harness's user-facing surfaces, tested the way a
// user hits them: signed HTTP API (via Playwright's request context), the
// bridge bootstrap endpoint, the Python bridge client as a subprocess, and
// the CLI `status` output contract (3–6 plain-language lines — goal §2.6).

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { test, expect, type APIRequestContext } from "@playwright/test";

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(import.meta.dirname, "..", "..");
const PORT = 8800 + Math.floor(Math.random() * 100); // random per run: no stale-server reuse
const BASE = `http://127.0.0.1:${PORT}`;
const SENDER = "playwright-e2e";

let secret = Buffer.alloc(0);
let server: ChildProcess | null = null;

async function makeRoot(): Promise<string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-pw-"));
  for (const dir of ["config", "autonomy", "secrets"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  // Shipped files only: a deployment's runtime files — the gitignored override
  // (src/config.ts LOCAL_CONFIG_FILE) and the live usage ledger — must never put a
  // developer's live mode, host paths or real spend into this sandbox. This spec
  // does not import src/, so the names are spelled out (tests/helpers.ts NOT_SHIPPED).
  const NOT_SHIPPED = new Set(["horizon.local.json", "usage-ledger.jsonl"]);
  const copy = (from: string, to: string): void => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (NOT_SHIPPED.has(entry.name)) continue;
      const s = path.join(from, entry.name);
      const d = path.join(to, entry.name);
      if (entry.isDirectory()) copy(s, d);
      else fs.copyFileSync(s, d);
    }
  };
  copy(path.join(PROJECT_ROOT, "config"), path.join(root, "config"));
  copy(path.join(PROJECT_ROOT, "autonomy"), path.join(root, "autonomy"));
  const cfgFile = path.join(root, "config/horizon.config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8")) as Record<string, unknown>;
  (cfg as { allowed_senders: string[] })["allowed_senders"] = [SENDER];
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  const secretText = randomBytes(32).toString("hex");
  fs.writeFileSync(path.join(root, "secrets/hmac.key"), secretText);
  // The server reads the key file as UTF-8 text — sign with exactly those bytes.
  secret = Buffer.from(secretText, "utf8");
  return root;
}

function signedHeaders(method: string, urlPath: string, body: string): Record<string, string> {
  const ts = Date.now().toString();
  const payload = [method.toUpperCase(), urlPath, ts, SENDER, createHash("sha256").update(body).digest("hex")].join("\n");
  return {
    "content-type": "application/json",
    "x-horizon-sender": SENDER,
    "x-horizon-ts": ts,
    "x-horizon-sig": createHmac("sha256", secret).update(payload).digest("hex"),
  };
}

let rootDir = "";
let runId = "";

test.beforeAll(async () => {
  rootDir = await makeRoot();
  server = spawn(
    "npx",
    ["tsx", "src/orchestrator/cli.ts", "serve", "--port", String(PORT), "--host", "127.0.0.1", "--root", rootDir],
    { cwd: PROJECT_ROOT, stdio: "ignore", detached: true },
  );
  // wait for the port
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${BASE}/runs`);
      if (res.status === 401) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
});

test.afterAll(async () => {
  if (server?.pid) {
    try {
      process.kill(-server.pid, "SIGTERM"); // its own process group (goal §8)
    } catch {
      try {
        server.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }
  }
});

test.describe("signed HTTP API surface", () => {
  test("unsigned request is rejected 401", async ({ request }: { request: APIRequestContext }) => {
    const res = await request.get(`${BASE}/runs`);
    expect(res.status()).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("rejected");
  });

  test("POST /runs acks with run_id + provisional brief", async ({ request }: { request: APIRequestContext }) => {
    const body = JSON.stringify({ text: "Playwright e2e objective for the harness.", chat_id: "pw", sender_id: SENDER });
    const res = await request.post(`${BASE}/runs`, { headers: signedHeaders("POST", "/runs", body), data: body });
    expect(res.status()).toBe(200);
    const parsed = (await res.json()) as { run_id: string; provisional_brief: { text: string; workspace: string } };
    expect(parsed.run_id).toMatch(/^r-/);
    expect(parsed.provisional_brief.text).toContain("Playwright e2e objective");
    runId = parsed.run_id;
  });

  test("status renders 3–6 plain-language lines (goal §2.6)", async ({ request }: { request: APIRequestContext }) => {
    test.skip(!runId, "run creation failed");
    const path = `/runs/${runId}/status`;
    const res = await request.get(`${BASE}${path}`, { headers: signedHeaders("GET", path, "") });
    expect(res.status()).toBe(200);
    const parsed = (await res.json()) as { status_lines: string[] };
    expect(parsed.status_lines.length).toBeGreaterThanOrEqual(3);
    expect(parsed.status_lines.length).toBeLessThanOrEqual(6);
    expect(parsed.status_lines[0]).toContain("Subgoal:");
    // §2.6: budget state carries the next window boundary in Asia/Singapore
    expect(parsed.status_lines.join(" ")).toContain("Asia/Singapore");
  });

  test("amend applies and returns a receipt-bearing amendment id", async ({ request }: { request: APIRequestContext }) => {
    test.skip(!runId, "run creation failed");
    const path = `/runs/${runId}/amend`;
    const body = JSON.stringify({ text: "Focus only on the signup flow." });
    const res = await request.post(`${BASE}${path}`, { headers: signedHeaders("POST", path, body), data: body });
    expect(res.status()).toBe(200);
    const parsed = (await res.json()) as { amendmentId: string; applied: boolean };
    expect(parsed.applied).toBe(true);
    expect(parsed.amendmentId).toMatch(/^am-/);
  });

  test("stop writes RUN_STOPPED and the status turns to the stopped contract", async ({ request }: { request: APIRequestContext }) => {
    test.skip(!runId, "run creation failed");
    const path = `/runs/${runId}/stop`;
    const res = await request.post(`${BASE}${path}`, { headers: signedHeaders("POST", path, "{}"), data: "{}" });
    expect(res.status()).toBe(200);
    const statusPath = `/runs/${runId}/status`;
    const status = await request.get(`${BASE}${statusPath}`, { headers: signedHeaders("GET", statusPath, "") });
    const parsed = (await status.json()) as { status_lines: string[] };
    const joined = parsed.status_lines.join(" ");
    expect(joined).toContain("Run is stopped");
    expect(joined).toContain("cancelled with it");
    expect(joined).not.toContain("to dispatch");
  });

  test("bridge bootstrap endpoint serves the python client (script only, no secret)", async ({ request }: { request: APIRequestContext }) => {
    const res = await request.get(`${BASE}/bridge/client.py`);
    expect(res.status()).toBe(200);
    const text = await res.text();
    expect(text).toContain("horizon-bridge");
    expect(text).toContain("x-horizon-sig");
    // the secret must never travel over this endpoint
    expect(text).not.toContain(secret.toString("hex"));
  });
});

test.describe("python bridge client (subprocess, the bot computer's real path)", () => {
  const bridgeHosts = "127.0.0.1";

  test("status via the python client returns the same contract", async () => {
    test.skip(!runId, "run creation failed");
    const env = {
      ...process.env,
      HORIZON_SECRET_FILE: path.join(rootDir, "secrets/hmac.key"),
      HORIZON_SENDER: SENDER,
      HORIZON_HOSTS: bridgeHosts,
      HORIZON_PORT: String(PORT),
    };
    const { stdout } = await execFileAsync("python3", [path.join(PROJECT_ROOT, "rakazo-bot/bridge/horizon-bridge.py"), "status", runId], { env, timeout: 30_000 });
    const parsed = JSON.parse(stdout) as { run_id: string; status_lines: string[] };
    expect(parsed.run_id).toBe(runId);
    expect(parsed.status_lines.length).toBeGreaterThanOrEqual(3);
  });

  test("start via the python client creates a run on disk", async () => {
    const env = {
      ...process.env,
      HORIZON_SECRET_FILE: path.join(rootDir, "secrets/hmac.key"),
      HORIZON_SENDER: SENDER,
      HORIZON_HOSTS: bridgeHosts,
      HORIZON_PORT: String(PORT),
    };
    const { stdout } = await execFileAsync(
      "python3",
      [path.join(PROJECT_ROOT, "rakazo-bot/bridge/horizon-bridge.py"), "Playwright bridge test: start a run from the python client."],
      { env, timeout: 30_000 },
    );
    const parsed = JSON.parse(stdout) as { run_id: string };
    expect(parsed.run_id).toMatch(/^r-/);
    // Expansion is async (goal §2.2): poll for the contract to land on disk.
    let contractFound = false;
    for (let i = 0; i < 30; i++) {
      if (fs.existsSync(path.join(rootDir, "runs", parsed.run_id, "contract.json"))) {
        contractFound = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(contractFound).toBe(true);
  });

  test("unreachable host list produces a readable failure, not a hang", async () => {
    const env = {
      ...process.env,
      HORIZON_SECRET_FILE: path.join(rootDir, "secrets/hmac.key"),
      HORIZON_SENDER: SENDER,
      HORIZON_HOSTS: "127.0.0.1",
      HORIZON_PORT: "9", // nothing listens here
    };
    try {
      await execFileAsync("python3", [path.join(PROJECT_ROOT, "rakazo-bot/bridge/horizon-bridge.py"), "status"], { env, timeout: 30_000 });
      throw new Error("bridge unexpectedly succeeded against a dead port");
    } catch (err) {
      const stderr = String((err as { stderr?: string }).stderr ?? "");
      expect(stderr).toContain("harness unreachable");
    }
  });
});

test.describe("CLI status output contract (the operator UI)", () => {
  test("horizon status renders the 3–6 line contract against a real run", async () => {
    test.skip(!runId, "run creation failed");
    const { stdout } = await execFileAsync(
      "npx",
      ["tsx", "src/orchestrator/cli.ts", "status", runId, "--root", rootDir],
      { cwd: PROJECT_ROOT, timeout: 60_000, encoding: "utf8" },
    );
    const lines = stdout.trim().split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines[0]).toContain("Subgoal:");
    expect(stdout).toContain("Asia/Singapore");
  });
});
