import { describe, expect, it } from "vitest";
import path from "node:path";
import { makeTestConfig } from "../src/config.ts";
import { nextWindowBoundary, peakStatusNow, sgtParts, timeMultiplier } from "../src/budget/window.ts";
import { loadConfig } from "../src/config.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
// Real rate-calendar from the repo.
const cfg = loadConfig(PROJECT_ROOT);

describe("peak calendar (goal §6.8; Asia/Singapore, UTC+8 fixed)", () => {
  it("labels Monday 14:00 SGT as peak and Monday 13:00 as off-peak", () => {
    // Monday 2026-11-30. 06:00 UTC = 14:00 SGT.
    const peakInstant = new Date("2026-11-30T06:00:00Z");
    expect(peakStatusNow(peakInstant, cfg.rateCalendar)).toEqual({ is_peak: true, label: "peak" });
    // 05:00 UTC = 13:00 SGT, still off-peak.
    expect(peakStatusNow(new Date("2026-11-30T05:00:00Z"), cfg.rateCalendar).is_peak).toBe(false);
  });

  it("treats weekends as off-peak (goal §6.8)", () => {
    // Saturday 2026-11-28, 06:00 UTC = 14:00 SGT on a Saturday.
    expect(peakStatusNow(new Date("2026-11-28T06:00:00Z"), cfg.rateCalendar).is_peak).toBe(false);
  });

  it("treats 18:00 SGT as the close of peak", () => {
    // Monday 10:00 UTC = 18:00 SGT → off-peak (window is [14:00, 18:00)).
    expect(peakStatusNow(new Date("2026-11-30T10:00:00Z"), cfg.rateCalendar).is_peak).toBe(false);
  });

  it("finds the next boundary across the peak↔off-peak flip", () => {
    // Monday 13:30 SGT (05:30 UTC) → next boundary is 14:00 peak open.
    const boundary = nextWindowBoundary(new Date("2026-11-30T05:30:00Z"), cfg.rateCalendar);
    expect(boundary.label).toBe("peak window opens");
    expect(boundary.is_peak_after).toBe(true);
    expect(sgtParts(new Date(boundary.at)).hhmm).toBe("14:00");
    // Boundary rendering is in Asia/Singapore (goal §2.6).
    expect(boundary.at_sgt).toContain("SGT");
  });

  it("applies the credit-plan multipliers: 0.5x off-peak, 1x peak", () => {
    const credits = makeTestConfig(PROJECT_ROOT).rateCalendar;
    credits.plan_generation = "credits";
    // 06:00 UTC = 14:00 SGT Monday → peak; 11:00 UTC = 19:00 SGT → off-peak.
    expect(timeMultiplier(credits, "glm-5.4", new Date("2026-11-30T06:00:00Z"))).toBe(1.0);
    expect(timeMultiplier(credits, "glm-5.4", new Date("2026-11-30T11:00:00Z"))).toBe(0.5);
  });

  it("applies legacy V2 rates: GLM-5.4 2x peak / 0.67x off-peak", () => {
    const legacy = makeTestConfig(PROJECT_ROOT).rateCalendar;
    legacy.plan_generation = "legacy_v2";
    expect(timeMultiplier(legacy, "glm-5.4", new Date("2026-11-30T06:00:00Z"))).toBe(2.0);
    expect(timeMultiplier(legacy, "glm-5.4", new Date("2026-11-30T11:00:00Z"))).toBeCloseTo(0.67);
    expect(timeMultiplier(legacy, "glm-5.3", new Date("2026-11-30T06:00:00Z"))).toBe(3.0);
    expect(timeMultiplier(legacy, "glm-5.3", new Date("2026-11-30T11:00:00Z"))).toBe(1.0);
  });
});
