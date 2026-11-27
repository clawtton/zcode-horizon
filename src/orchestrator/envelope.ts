// Envelope checking — goal-v3 §3.4/§3.5/§11. Reversible filesystem changes
// inside a probe's worktree need no approval; writes outside path_scopes are
// checked against the envelope and get the nearest in-envelope substitute
// (ENVELOPE_SUBSTITUTE) instead of an approval prompt. No substitute ⇒ park.

import fsSync from "node:fs";
import path from "node:path";

export interface EnvelopeDecision {
  allowed: boolean;
  /** Set when an in-envelope substitute exists (goal §3.4). */
  substitute?: { original: string; narrowed: string; note: string };
  violation?: "OUT_OF_ENVELOPE";
}

export function pathInScopes(target: string, scopes: string[]): boolean {
  const resolved = path.resolve(target);
  return scopes.some((scope) => {
    const abs = path.resolve(scope);
    const rel = path.relative(abs, resolved);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

/** Nearest in-envelope substitute (§3.4): local build instead of deploy,
 * staging instead of production, narrower scope, cheaper replication. For a
 * path write outside the scopes, the substitute is a mirrored staging path
 * inside the first scope. */
export function nearestInEnvelopeSubstitute(target: string, scopes: string[]): string | null {
  const resolved = path.resolve(target);
  // Already inside a scope: no substitute needed.
  if (pathInScopes(resolved, scopes)) return null;
  const base = path.basename(resolved);
  if (!base || base === "." || base === path.sep) return null;
  for (const scope of scopes) {
    const abs = path.resolve(scope);
    if (!fsSync.existsSync(abs) || !fsSync.statSync(abs).isDirectory()) continue;
    return path.join(abs, ".envelope-substitute", base);
  }
  return null;
}

export function checkEnvelopeWrite(target: string, scopes: string[], opts: { disabled?: boolean } = {}): EnvelopeDecision {
  if (opts.disabled) return { allowed: true }; // test-only: envelope check off (gate 6)
  if (pathInScopes(target, scopes)) return { allowed: true };
  const narrowed = nearestInEnvelopeSubstitute(target, scopes);
  if (narrowed) {
    return {
      allowed: false,
      substitute: {
        original: target,
        narrowed,
        note: "write redirected to an in-envelope staging path (ENVELOPE_SUBSTITUTE; goal §3.4)",
      },
    };
  }
  return { allowed: false, violation: "OUT_OF_ENVELOPE" };
}
