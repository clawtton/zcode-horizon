// HTTP API — goal-v3 §14. All routes signed (§2.1); the bridge signs requests
// with a shared HMAC secret; unsigned requests and non-allowlisted senders are
// rejected and logged, never executed (§2.1).

import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import type { Config } from "../config.ts";
import {
  loadOrCreateSecret,
  verifyRequest,
  SIGNATURE_HEADER,
  SENDER_HEADER,
  TIMESTAMP_HEADER,
} from "../api/auth.ts";
import type { RunService } from "../api/runs.ts";
import { IntakeRejectedError } from "../api/runs.ts";
import { appendEscalation } from "./autonomy.ts";

const MAX_BODY_BYTES = 1_000_000;

export interface ApiServerOptions {
  port: number;
  host?: string;
}

interface ParsedRequest {
  method: string;
  urlPath: string;
  body: string;
}

export function createServer(cfg: Config, service: RunService, opts: ApiServerOptions): Promise<http.Server> {
  const secretFile = cfg.horizon.secrets.hmac_secret_file
    ? path.join(cfg.root, cfg.horizon.secrets.hmac_secret_file)
    : path.join(cfg.root, "secrets/hmac.key");
  const secret = loadOrCreateSecret(secretFile);

  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      void handle(req, res, {
        method: req.method ?? "GET",
        urlPath: (req.url ?? "/").split("?")[0]!,
        body: Buffer.concat(chunks).toString("utf8"),
      });
    });
    req.on("error", () => {
      /* connection torn down */
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, parsed: ParsedRequest): Promise<void> {
    const sendJson = (status: number, payload: unknown): void => {
      const body = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    };
    try {
      // Bootstrap endpoint: serve the bridge client script (no secret inside;
      // the secret travels via the bot's vault or provisioned file — goal §11).
      if (parsed.method === "GET" && parsed.urlPath === "/bridge/client.py") {
        // Resolve relative to the harness install (cwd) with cfg.root as a
        // fallback — sandbox test roots do not carry the rakazo-bot tree.
        const candidates = [
          path.join(process.cwd(), "rakazo-bot/bridge/horizon-bridge.py"),
          path.join(cfg.root, "rakazo-bot/bridge/horizon-bridge.py"),
        ];
        const file = candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]!;
        try {
          const contents = fs.readFileSync(file, "utf8");
          res.writeHead(200, { "content-type": "text/x-python" });
          res.end(contents);
        } catch {
          sendJson(404, { error: "bridge script not found" });
        }
        return;
      }
      // Auth: headers preferred; §2.1 also shows {sig} in the POST body — accept
      // body-carried credentials for bridges that cannot set headers.
      let bodyObj: Record<string, unknown> = {};
      try {
        bodyObj = parsed.body ? (JSON.parse(parsed.body) as Record<string, unknown>) : {};
      } catch {
        sendJson(400, { error: "invalid JSON body" });
        return;
      }
      const sender = (req.headers[SENDER_HEADER] as string | undefined) ?? (bodyObj["sender_id"] as string | undefined);
      const sig = (req.headers[SIGNATURE_HEADER] as string | undefined) ?? (bodyObj["sig"] as string | undefined);
      const ts = (req.headers[TIMESTAMP_HEADER] as string | undefined) ?? (bodyObj["ts"] as string | undefined);
      // Guard: sender allowlist (gate 6 disables it via the test-only flag).
      const allowlistGuardOn = (await import("../config.ts")).guardEnabled(cfg.horizon, "sender_allowlist");
      const auth = verifyRequest({
        secret,
        method: parsed.method,
        urlPath: parsed.urlPath,
        body: parsed.body,
        tsHeader: ts,
        sigHeader: sig,
        senderHeader: sender,
        allowedSenders: allowlistGuardOn ? cfg.horizon.allowed_senders : ["*"],
      });
      if (!auth.ok) {
        await appendEscalation(path.join(cfg.root, "autonomy/escalations.jsonl"), "auth_rejected", `${parsed.method} ${parsed.urlPath}: ${auth.reason}`);
        sendJson(401, { error: "rejected", reason: auth.reason });
        return;
      }

      const route = matchRoute(parsed.method, parsed.urlPath);
      if (!route) {
        sendJson(404, { error: "no route" });
        return;
      }
      switch (route.kind) {
        case "create": {
          try {
            const handle = service.createRun({
              text: String(bodyObj["text"] ?? ""),
              chat_id: String(bodyObj["chat_id"] ?? ""),
              sender_id: String(sender ?? ""),
            });
            sendJson(200, { run_id: handle.run_id, provisional_brief: handle.provisional_brief });
          } catch (err) {
            if (err instanceof IntakeRejectedError) sendJson(403, { error: "rejected", reason: err.message });
            else throw err;
          }
          return;
        }
        case "list": {
          sendJson(200, { runs: service.getRunIds() });
          return;
        }
        case "status": {
          sendJson(200, { run_id: route.id, status_lines: await service.status(route.id) });
          return;
        }
        case "handoff": {
          const file = path.join(cfg.root, "runs", route.id!, "state/handoff.json");
          try {
            sendJson(200, JSON.parse(fs.readFileSync(file, "utf8")));
          } catch {
            sendJson(404, { error: "no handoff for run" });
          }
          return;
        }
        case "amend": {
          const result = await service.amend(route.id!, String(sender), String(bodyObj["text"] ?? ""));
          sendJson(200, { ...result, applied: true });
          return;
        }
        case "pause": {
          await service.pause(route.id!, String(sender));
          sendJson(200, { paused: true });
          return;
        }
        case "resume": {
          await service.resume(route.id!, String(sender));
          sendJson(200, { resumed: true });
          return;
        }
        case "stop": {
          await service.stop(route.id!, String(sender));
          sendJson(200, { stopped: true });
          return;
        }
        case "stopAll": {
          for (const id of service.getRunIds()) await service.stop(id, String(sender), "stop-all");
          sendJson(200, { stopped: service.getRunIds() });
          return;
        }
        case "budget": {
          // Full budget endpoint lands with the governor; window info is real now.
          const { nextWindowBoundary, peakStatusNow } = await import("../budget/window.ts");
          const now = new Date();
          sendJson(200, {
            now: now.toISOString(),
            peak_or_offpeak: peakStatusNow(now, cfg.rateCalendar),
            next_window: nextWindowBoundary(now, cfg.rateCalendar),
            budget: service.budgetSnapshot(now),
          });
          return;
        }
      }
    } catch (err) {
      sendJson(500, { error: err instanceof Error ? err.message : String(err as unknown) });
    }
  }

    server.listen(opts.port, opts.host ?? "127.0.0.1", () => resolve(server));
  });
}

type Route =
  | { kind: "create" }
  | { kind: "list" }
  | { kind: "status"; id: string }
  | { kind: "handoff"; id: string }
  | { kind: "amend"; id: string }
  | { kind: "pause"; id: string }
  | { kind: "resume"; id: string }
  | { kind: "stop"; id: string }
  | { kind: "stopAll" }
  | { kind: "budget" };

function matchRoute(method: string, urlPath: string): Route | null {
  const parts = urlPath.split("/").filter(Boolean);
  if (method === "POST" && urlPath === "/runs") return { kind: "create" };
  if (method === "GET" && urlPath === "/runs") return { kind: "list" };
  if (method === "POST" && urlPath === "/stop-all") return { kind: "stopAll" };
  if (method === "GET" && urlPath === "/budget") return { kind: "budget" };
  if (parts[0] === "runs" && parts[1]) {
    const id = parts[1]!;
    if (parts.length === 3 && parts[2] === "status" && method === "GET") return { kind: "status", id };
    if (parts.length === 3 && parts[2] === "handoff" && method === "GET") return { kind: "handoff", id };
    if (parts.length === 3 && parts[2] === "amend" && method === "POST") return { kind: "amend", id };
    if (parts.length === 3 && parts[2] === "pause" && method === "POST") return { kind: "pause", id };
    if (parts.length === 3 && parts[2] === "resume" && method === "POST") return { kind: "resume", id };
    if (parts.length === 3 && parts[2] === "stop" && method === "POST") return { kind: "stop", id };
  }
  return null;
}
