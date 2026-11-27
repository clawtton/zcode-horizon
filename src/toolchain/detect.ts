// Toolchain detection — goal-v3 §8. `src/toolchain/detect.ts` resolves the
// runner from the anchor and records {runner, argv_template, manifest_path,
// interpreter_version, lockfile_hash} on the claim; ambiguous ⇒ the director
// decides and logs why. Unknown runners ⇒ write the runner and manifest first.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

export interface ToolchainResolution {
  runner: string;
  argv_template: string[];
  manifest_path: string | null;
  interpreter_version: string | null;
  lockfile_hash: string | null;
}

export class ToolchainMisrouteError extends Error {}

interface RunnerProbe {
  runner: string;
  argvTemplate: (file: string) => string[];
  manifest: string[];
  versionArg: string[];
  /** Command that prints the interpreter version. */
  versionCmd?: [string, string[]];
}

const PROBES: RunnerProbe[] = [
  {
    runner: "pytest",
    argvTemplate: (f) => ["python3", "-m", "pytest", "-q", f],
    manifest: ["pytest.ini", "pyproject.toml", "setup.cfg", "conftest.py"],
    versionArg: ["--version"],
    versionCmd: ["python3", ["-m", "pytest", "--version"]],
  },
  {
    runner: "python -m",
    argvTemplate: (f) => ["python3", "-m", f],
    manifest: ["pyproject.toml", "requirements.txt"],
    versionArg: ["--version"],
    versionCmd: ["python3", ["--version"]],
  },
  {
    runner: "node",
    argvTemplate: (f) => ["node", f],
    manifest: ["package.json"],
    versionArg: ["--version"],
    versionCmd: ["node", ["--version"]],
  },
  {
    runner: "cargo test",
    argvTemplate: () => ["cargo", "test", "--quiet"],
    manifest: ["Cargo.toml"],
    versionArg: ["--version"],
    versionCmd: ["cargo", ["--version"]],
  },
  {
    runner: "go test",
    argvTemplate: (f) => ["go", "test", f],
    manifest: ["go.mod"],
    versionArg: ["help"],
    versionCmd: ["go", ["version"]],
  },
  {
    runner: "make",
    argvTemplate: (f) => ["make", f],
    manifest: ["Makefile"],
    versionArg: ["--version"],
    versionCmd: ["make", ["--version"]],
  },
  {
    runner: "bash",
    argvTemplate: (f) => ["bash", f],
    manifest: [],
    versionArg: ["--version"],
    versionCmd: ["bash", ["--version"]],
  },
];

function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Resolve the runner from the anchor's manifests. Throws on runners outside
 * `allowedToolchains` (guard: toolchain misroute, gate 6) unless disabled. */
export function detectToolchain(
  workspace: string,
  allowedToolchains: string[],
  opts: { disabled?: boolean } = {},
): ToolchainResolution | null {
  const matches: { probe: RunnerProbe; manifest: string }[] = [];
  for (const probe of PROBES) {
    if (!allowedToolchains.includes(probe.runner) && !opts.disabled) continue;
    for (const manifest of probe.manifest) {
      const file = path.join(workspace, manifest);
      if (fs.existsSync(file)) {
        matches.push({ probe, manifest: file });
        break;
      }
    }
  }
  const unique = new Set(matches.map((m) => m.probe.runner));
  if (unique.size > 1) {
    // Ambiguous ⇒ the director decides and logs why (goal §8); detection
    // refuses to guess.
    throw new ToolchainMisrouteError(`ambiguous toolchain: ${[...unique].join(", ")}`);
  }
  const match = matches[0];
  if (!match) return null;
  let interpreterVersion: string | null = null;
  if (match.probe.versionCmd) {
    try {
      interpreterVersion = execFileSync(match.probe.versionCmd[0], match.probe.versionCmd[1], {
        encoding: "utf8",
        timeout: 10_000,
      }).split("\n")[0]!.trim();
    } catch {
      interpreterVersion = null;
    }
  }
  return {
    runner: match.probe.runner,
    argv_template: match.probe.argvTemplate("TARGET"),
    manifest_path: match.manifest,
    interpreter_version: interpreterVersion,
    lockfile_hash: lockfileHash(workspace),
  };
}

function lockfileHash(workspace: string): string | null {
  for (const lock of ["package-lock.json", "poetry.lock", "Cargo.lock", "go.sum", "uv.lock"]) {
    const file = path.join(workspace, lock);
    if (fs.existsSync(file)) return sha256File(file);
  }
  return null;
}
