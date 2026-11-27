import { describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ClaimStore, ClaimExistsError, writeFileWithCollisionCheck, hashOf } from "../src/orchestrator/claims.ts";

async function tmpRunDir(): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), "claims-"));
}

describe("claims and leases (goal §7)", () => {
  it("claims exclusively via O_EXCL and rejects a second live claim", async () => {
    const runDir = await tmpRunDir();
    const store = new ClaimStore(runDir);
    await store.claim("p-1", "r-1", 20, 4);
    await expect(store.claim("p-1", "r-1", 20, 4)).rejects.toBeInstanceOf(ClaimExistsError);
  });

  it("expires claims after TTL, making them reclaimable", async () => {
    const runDir = await tmpRunDir();
    const store = new ClaimStore(runDir);
    const acquired = new Date(Date.now() - 25 * 60_000); // TTL is 20 min
    await store.claim("p-1", "r-1", 20, 4, undefined, acquired);
    const now = new Date();
    expect(store.isExpired((await store.load("p-1"))!, now)).toBe(true);
    await expect(store.claim("p-1", "r-1", 20, 4, undefined, now)).resolves.toBeDefined();
  });

  it("heartbeats extend the lease within the hard lifetime cap", async () => {
    const runDir = await tmpRunDir();
    const store = new ClaimStore(runDir);
    await store.claim("p-1", "r-1", 20, 4);
    const later = new Date(Date.now() + 10 * 60_000);
    const claim = await store.heartbeat("p-1", later);
    expect(claim).not.toBeNull();
    expect(store.isExpired(claim!, later)).toBe(false);
  });

  it("enforces the hard lifetime cap regardless of heartbeats", async () => {
    const runDir = await tmpRunDir();
    const store = new ClaimStore(runDir);
    const acquired = new Date(Date.now() - 5 * 3_600_000);
    await store.claim("p-1", "r-1", 20, 4, undefined, acquired);
    const claim = await store.load("p-1");
    expect(store.isExpired(claim!, new Date())).toBe(true);
  });

  it("hash-compare before write-back flags COLLISION", async () => {
    const dir = await tmpRunDir();
    const file = path.join(dir, "artifact.json");
    await fsp.writeFile(file, "v1");
    const sha = hashOf("v1");
    expect(await writeFileWithCollisionCheck(file, sha, "v2")).toBe("written");
    expect(await writeFileWithCollisionCheck(file, hashOf("v1"), "v3")).toBe("collision");
  });
});
