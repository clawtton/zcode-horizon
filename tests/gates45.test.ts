import { describe, expect, it } from "vitest";
import { simulate } from "../src/orchestrator/simulate.ts";
import { dryRun } from "../src/orchestrator/dry-run.ts";

// §15.4: `horizon dry-run` exits 0 and prints every required section.
describe("gate 4: dry-run", () => {
  it("walks all 22 sections with every expectation green", async () => {
    // Capture stdout so the suite stays quiet but the composition is real.
    const writes: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    let code = 1;
    try {
      code = await dryRun();
    } finally {
      process.stdout.write = orig;
    }
    expect(code).toBe(0);
    const out = writes.join("");
    expect(out).toContain("dry-run PASSED");
    expect(out).not.toContain("FAIL:");
    for (const section of [
      "intake expansion from a raw sentence",
      "3 ambiguities turned into read-only exploration probes",
      "one full MEA round",
      "INTEGRITY_VIOLATION and restored",
      "a budget walk through all four states",
      "a Python fixture run via pytest",
      "an ENVELOPE_SUBSTITUTE",
      "a harness amendment self-ratified then rolled back",
      "a human stop honoured within 30s",
      "a successor objective after done_definition",
      "byte-identical state",
    ]) {
      expect(out).toContain(section);
    }
  }, 120_000);
});

// §15.5 / §15.5b (mock adapter, fake clock, offline).
describe("gate 5: simulate", () => {
  it("10-hour simulation passes every §15.5 invariant offline", async () => {
    const result = await simulate({
      hours: 10,
      start: "Mon 10:00 Asia/Singapore",
      seed: 20261128,
      crashAtMinute: 120,
    });
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.summary["tokens_offpeak_share"]).toBeGreaterThanOrEqual(0.75);
    expect(result.summary["handoff_resumes"]).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it("168-hour fast simulation proves weekly pacing and planted calendar drift", async () => {
    const result = await simulate({
      hours: 168,
      start: "Mon 10:00 Asia/Singapore",
      fast: true,
      seed: 20261128,
      plantCalendarDrift: true,
      crashAtMinute: 600,
    });
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.summary["calendar_updates"]).toBeGreaterThanOrEqual(1);
  }, 480_000);
});
