import { describe, expect, it } from "vitest";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { makeSandboxRoot, signBody } from "./helpers.ts";
import { MockAdapter } from "../src/models/mock.ts";
import { RunService } from "../src/api/runs.ts";
import { createServer } from "../src/orchestrator/server.ts";

function post(port: number, urlPath: string, sender: string, bodyObj: unknown, secret: Buffer, withAuth = true): Promise<{ status: number; body: string }> {
  const body = JSON.stringify(bodyObj);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (withAuth) Object.assign(headers, signBody(secret, "POST", urlPath, sender, body));
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method: "POST", headers }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function get(port: number, urlPath: string, sender: string, secret: Buffer): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = signBody(secret, "GET", urlPath, sender, "");
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method: "GET", headers }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("signed HTTP API (goal §14)", () => {
  it("POST /runs returns a run id and provisional brief within the ack deadline", async () => {
    const { cfg, secret } = await makeSandboxRoot();
    const service = new RunService(cfg, { primary: new MockAdapter(), secondary: new MockAdapter() }, { runsRoot: path.join(cfg.root, "runs") });
    const server = await createServer(cfg, service, { port: 0 });
    const port = (server.address() as { port: number }).port;
    const started = Date.now();
    const res = await post(port, "/runs", "test-sender", { text: "Ship the release notes.", chat_id: "chat-9" }, secret);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body) as { run_id: string };
    expect(parsed.run_id).toMatch(/^r-/);
    server.close();
  });

  it("rejects unsigned and non-allowlisted requests with 401", async () => {
    const { cfg, secret } = await makeSandboxRoot();
    const service = new RunService(cfg, { primary: new MockAdapter(), secondary: new MockAdapter() }, { runsRoot: path.join(cfg.root, "runs") });
    const server = await createServer(cfg, service, { port: 0 });
    const port = (server.address() as { port: number }).port;
    const unsigned = await post(port, "/runs", "test-sender", { text: "x", chat_id: "c" }, secret, false);
    expect(unsigned.status).toBe(401);
    const stranger = await post(port, "/runs", "not-allowlisted", { text: "x", chat_id: "c" }, secret);
    expect(stranger.status).toBe(401);
    expect(JSON.parse(stranger.body)["reason"]).toContain("not allowlisted");
    server.close();
  });

  it("status and handoff endpoints answer from handoff + task state", async () => {
    const { cfg, secret } = await makeSandboxRoot();
    const service = new RunService(cfg, { primary: new MockAdapter(), secondary: new MockAdapter() }, { runsRoot: path.join(cfg.root, "runs") });
    const server = await createServer(cfg, service, { port: 0 });
    const port = (server.address() as { port: number }).port;
    const created = await post(port, "/runs", "test-sender", { text: "Inventory the docs.", chat_id: "c" }, secret);
    const { run_id } = JSON.parse(created.body) as { run_id: string };
    await service.waitForExpansion(run_id);
    const status = await get(port, `/runs/${run_id}/status`, "test-sender", secret);
    expect(status.status).toBe(200);
    const lines = (JSON.parse(status.body) as { status_lines: string[] }).status_lines;
    expect(lines.length).toBeGreaterThanOrEqual(3);
    const handoff = await get(port, `/runs/${run_id}/handoff`, "test-sender", secret);
    expect(handoff.status).toBe(200);
    expect((JSON.parse(handoff.body) as { run_id: string }).run_id).toBe(run_id);
    server.close();
  });

  it("stop via API writes final-report.md and RUN_STOPPED (gate 4: stop honoured)", async () => {
    const { cfg, secret } = await makeSandboxRoot();
    const service = new RunService(cfg, { primary: new MockAdapter(), secondary: new MockAdapter() }, { runsRoot: path.join(cfg.root, "runs") });
    const server = await createServer(cfg, service, { port: 0 });
    const port = (server.address() as { port: number }).port;
    const created = await post(port, "/runs", "test-sender", { text: "Long objective.", chat_id: "c" }, secret);
    const { run_id } = JSON.parse(created.body) as { run_id: string };
    await service.waitForExpansion(run_id);
    const stopped = await post(port, `/runs/${run_id}/stop`, "test-sender", {}, secret);
    expect(stopped.status).toBe(200);
    expect(fs.existsSync(path.join(cfg.root, "runs", run_id, "final-report.md"))).toBe(true);
    const events = fs.readFileSync(path.join(cfg.root, "runs", run_id, "state/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string });
    expect(events.some((e) => e.type === "RUN_STOPPED")).toBe(true);
    server.close();
  });
});
