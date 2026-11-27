import { describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeRunDir, safeRunSubdir, componentName, assertNoSymlinkComponents } from "../src/orchestrator/run-boundary.ts";

async function tmpRoot(): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), "runbound-"));
}

describe("run boundary (goal §3.1; port of run_boundary.py)", () => {
  it("accepts a plain run id and creates-or-returns the canonical dir", async () => {
    const root = await tmpRoot();
    expect(safeRunDir(root, "r-abc123")).toBe(path.join(root, "r-abc123"));
    fs.mkdirSync(path.join(root, "r-abc123"), { recursive: true });
    expect(safeRunDir(root, "r-abc123")).toBe(path.join(root, "r-abc123"));
  });

  it("rejects symlinked run directories even when they point inside the root", async () => {
    const root = await tmpRoot();
    fs.mkdirSync(path.join(root, "real-run"), { recursive: true });
    fs.symlinkSync(path.join(root, "real-run"), path.join(root, "linked-run"));
    expect(safeRunDir(root, "linked-run")).toBeNull();
  });

  it("allows a symlinked runs root itself (upstream resolves it) but never a link below it", async () => {
    const root = await tmpRoot();
    fs.mkdirSync(path.join(root, "shared", "real"), { recursive: true });
    fs.symlinkSync(path.join(root, "shared"), path.join(root, "alias"));
    // Upstream `safe_run_dir` resolves the runs root first, then builds the
    // candidate below it — the returned path is canonical.
    const resolved = safeRunDir(path.join(root, "alias"), "real");
    expect(resolved).toBe(path.join(root, "shared", "real"));
  });

  it("rejects traversal, separators, control chars, and oversized ids", async () => {
    const root = await tmpRoot();
    expect(safeRunDir(root, "../escape")).toBeNull();
    expect(safeRunDir(root, "a/b")).toBeNull();
    expect(safeRunDir(root, "a\\b")).toBeNull();
    expect(componentName("bad\u0000id")).toBeNull();
    expect(componentName("x".repeat(129))).toBeNull();
    expect(componentName(".")).toBeNull();
    expect(componentName("..")).toBeNull();
    expect(componentName("r-ok")).toBe("r-ok");
  });

  it("validates subdirs against symlink swaps (logs -> ../other-run/logs)", async () => {
    const root = await tmpRoot();
    fs.mkdirSync(path.join(root, "r-1", "state"), { recursive: true });
    fs.mkdirSync(path.join(root, "r-2", "state"), { recursive: true });
    // Replace r-1/state with a link to r-2/state.
    fs.rmdirSync(path.join(root, "r-1", "state"));
    fs.symlinkSync(path.join(root, "r-2", "state"), path.join(root, "r-1", "state"));
    expect(safeRunSubdir(root, path.join(root, "r-1"), "state")).toBeNull();
    expect(safeRunSubdir(root, path.join(root, "r-1"), "fresh-subdir")).toBeDefined();
  });

  it("assertNoSymlinkComponents throws on any link in the path", async () => {
    const root = await tmpRoot();
    fs.mkdirSync(path.join(root, "real"), { recursive: true });
    fs.symlinkSync(path.join(root, "real"), path.join(root, "link"));
    expect(() => assertNoSymlinkComponents(root, path.join(root, "link", "x"))).toThrow();
    expect(() => assertNoSymlinkComponents(root, path.join(root, "real", "x"))).not.toThrow();
  });
});
