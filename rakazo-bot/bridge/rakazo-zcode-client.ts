// Rakazo⇄ZCode bridge client — goal-v3 §14 rakazo-bot/bridge. The only human
// surface is chat with the Rakazo bot; this client posts chat messages to the
// harness's signed HTTP API and renders status replies.
//
// Run inside the Rakazo bot host:
//   HORIZON_URL=http://127.0.0.1:8790 HORIZON_SENDER=<allowlisted sender> \
//   HORIZON_HMAC_KEY_FILE=/etc/zcode-horizon/hmac.key npx tsx rakazo-bot/bridge/rakazo-zcode-client.ts "<message>"

import fs from "node:fs";
import http from "node:http";
import { createHash, createHmac } from "node:crypto";

const BASE = process.env["HORIZON_URL"] ?? "http://127.0.0.1:8790";
const SENDER = process.env["HORIZON_SENDER"] ?? "";
const KEY_FILE = process.env["HORIZON_HMAC_KEY_FILE"] ?? "secrets/hmac.key";

const secret = Buffer.from(fs.readFileSync(KEY_FILE, "utf8").trim(), "utf8");

function sign(method: string, urlPath: string, body: string): Record<string, string> {
  const ts = Date.now();
  const payload = [
    method.toUpperCase(),
    urlPath,
    String(ts),
    SENDER,
    createHash("sha256").update(body).digest("hex"),
  ].join("\n");
  return {
    "content-type": "application/json",
    "x-horizon-sender": SENDER,
    "x-horizon-ts": String(ts),
    "x-horizon-sig": createHmac("sha256", secret).update(payload).digest("hex"),
  };
}

function request(method: string, urlPath: string, bodyObj?: unknown): Promise<{ status: number; body: string }> {
  const body = bodyObj === undefined ? "" : JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: new URL(BASE).hostname, port: Number(new URL(BASE).port ?? 8790), path: urlPath, method, headers: sign(method, urlPath, body) },
      (res) => {
        let data = "";
        res.on("data", (c: Buffer) => (data += c.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** §2.5 classification mirrors the harness: stop/pause/resume by keyword
 * first, model second — so they work even when the model is unavailable. */
function classify(text: string): { kind: string; runId?: string; body?: string } {
  const runMatch = /\br-(?:[a-z0-9]+-)?[a-z0-9]+\b/i.exec(text);
  const runId = runMatch?.[0];
  const lower = text.toLowerCase();
  if (/\b(stop|halt|abort)\b/.test(lower)) return { kind: "stop", runId };
  if (/\bpause\b/.test(lower)) return { kind: "pause", runId };
  if (/\b(resume|continue)\b/.test(lower)) return { kind: "resume", runId };
  if (/\bstatus\b/.test(lower) || lower.endsWith("?")) return { kind: "status", runId };
  return { kind: "amend-or-new", body: text };
}

async function sendMessage(text: string): Promise<void> {
  const classified = classify(text);
  let res: { status: number; body: string };
  switch (classified.kind) {
    case "status":
      res = await request("GET", `/runs/${classified.runId ?? ""}/status`.replace("//", "/"));
      break;
    case "stop":
      if (!classified.runId) {
        res = await request("POST", "/stop-all", {});
      } else {
        res = await request("POST", `/runs/${classified.runId}/stop`, {});
      }
      break;
    case "pause":
      res = await request("POST", `/runs/${classified.runId}/pause`, {});
      break;
    case "resume":
      res = await request("POST", `/runs/${classified.runId}/resume`, {});
      break;
    default: {
      // New objective or amendment: one sentence becomes a run (goal §2.1).
      res = await request("POST", "/runs", { text, chat_id: process.env["HORIZON_CHAT_ID"] ?? "rakazo", sender_id: SENDER });
      break;
    }
  }
  // §2.6: status is rendered, not dumped — the bridge prints what came back,
  // truncated to the bot's message budget (unsolicited messages coalesce to
  // one per bot_min_interval_s; goal §3.6).
  if (res.status === 200 && res.body.startsWith("{")) {
    try {
      const parsed = JSON.parse(res.body) as Record<string, unknown>;
      if (Array.isArray(parsed["status_lines"])) {
        for (const line of parsed["status_lines"] as string[]) console.log(line);
        return;
      }
      if (parsed["run_id"] && parsed["provisional_brief"]) {
        console.log(`Run accepted: ${String(parsed["run_id"])} — expansion is running; you'll get 3 questions max, answers never block (goal §2.4).`);
        return;
      }
    } catch {
      /* fall through to raw */
    }
  }
  console.log(res.status === 200 ? res.body.slice(0, 2000) : `rejected (${res.status}): ${res.body.slice(0, 300)}`);
}

const text = process.argv.slice(2).join(" ").trim();
if (!text) {
  console.error("usage: rakazo-zcode-client.ts \"<chat message>\"");
  process.exit(2);
}
void sendMessage(text).then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
