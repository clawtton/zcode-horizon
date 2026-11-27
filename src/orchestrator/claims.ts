// Claims and leases — goal-v3 §7: claim first via `state/claims/<probe_id>.json`
// created with exclusive create (O_EXCL); TTL with heartbeat; expiry makes the
// probe reclaimable. Hash-compare before write-back guards COLLISIONs.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

export interface Claim {
  probe_id: string;
  run_id: string;
  holder: string;
  acquired_at: string;
  last_heartbeat: string;
  lease_expires_at: string;
  max_lease_lifetime_at: string;
  ttl_min: number;
  max_lease_lifetime_h: number;
  toolchain?: Record<string, unknown>;
}

export class ClaimExistsError extends Error {
  constructor(public readonly existing: Claim) {
    super(`probe already claimed: ${existing.probe_id}`);
  }
}

export class ClaimStore {
  private readonly dir: string;
  private expiryGuardDisabled = false;

  constructor(runDir: string, opts: { disableExpiryGuard?: boolean } = {}) {
    this.dir = path.join(runDir, "state/claims");
    this.expiryGuardDisabled = opts.disableExpiryGuard ?? false;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** O_EXCL create; throws ClaimExistsError when a live claim already exists.
   * An expired claim is removed first, making it reclaimable. */
  async claim(
    probeId: string,
    runId: string,
    ttlMin: number,
    maxLifetimeH: number,
    toolchain?: Record<string, unknown>,
    now: Date = new Date(),
  ): Promise<Claim> {
    const existing = await this.load(probeId, now);
    if (existing && !this.isExpired(existing, now)) {
      throw new ClaimExistsError(existing);
    }
    if (existing) {
      await fsp.rm(this.file(probeId), { force: true });
    }
    const file = this.file(probeId);
    const claim: Claim = {
      probe_id: probeId,
      run_id: runId,
      holder: `pid-${process.pid}`,
      acquired_at: now.toISOString(),
      last_heartbeat: now.toISOString(),
      lease_expires_at: new Date(now.getTime() + ttlMin * 60_000).toISOString(),
      max_lease_lifetime_at: new Date(now.getTime() + maxLifetimeH * 3_600_000).toISOString(),
      ttl_min: ttlMin,
      max_lease_lifetime_h: maxLifetimeH,
      toolchain,
    };
    const handle = await fsp.open(file, "wx"); // exclusive create
    try {
      await handle.writeFile(JSON.stringify(claim, null, 2));
      await handle.sync();
    } finally {
      await handle.close();
    }
    return claim;
  }

  async heartbeat(probeId: string, now: Date = new Date()): Promise<Claim | null> {
    const claim = await this.load(probeId, now);
    if (!claim || this.isExpired(claim, now)) return null;
    claim.last_heartbeat = now.toISOString();
    claim.lease_expires_at = new Date(now.getTime() + claim.ttl_min * 60_000).toISOString();
    await fsp.writeFile(this.file(probeId), JSON.stringify(claim, null, 2));
    return claim;
  }

  async release(probeId: string): Promise<void> {
    await fsp.rm(this.file(probeId), { force: true });
  }

  async load(probeId: string, _now?: Date): Promise<Claim | null> {
    try {
      return JSON.parse(await fsp.readFile(this.file(probeId), "utf8")) as Claim;
    } catch {
      return null;
    }
  }

  isExpired(claim: Claim, now: Date = new Date()): boolean {
    // Test-only override (gate 6): with the guard disabled, expired claims are
    // treated as live — the mutation test fails when this is on.
    if (this.expiryGuardDisabled) return false;
    // Hard lifetime cap first, then TTL-with-heartbeat.
    if (now.getTime() > new Date(claim.max_lease_lifetime_at).getTime()) return true;
    return now.getTime() > new Date(claim.lease_expires_at).getTime();
  }

  private file(probeId: string): string {
    return path.join(this.dir, `${probeId}.json`);
  }
}

/** Hash-compare before write-back; mismatch ⇒ COLLISION (goal §7). */
export function hashOf(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}

export async function writeFileWithCollisionCheck(
  file: string,
  expectedPrevSha256: string | null,
  contents: string,
): Promise<"written" | "collision"> {
  try {
    const prev = await fsp.readFile(file, "utf8");
    if (expectedPrevSha256 !== null && hashOf(prev) !== expectedPrevSha256) {
      return "collision";
    }
  } catch {
    if (expectedPrevSha256 !== null) return "collision";
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, contents);
  return "written";
}
