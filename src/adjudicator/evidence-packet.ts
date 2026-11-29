// Workspace evidence packet — what an adjudicator that cannot open the
// workspace verifies against.
//
// The GLM adjudicator runs in plan mode and inspects the workspace itself. The
// premium lane (docs/two-lane-design.md) is tool-less by construction: until
// this packet it saw only the executor's report, so its verdict was a reading
// of the executor's say-so — the opposite of "verify the environment, not the
// claim". The supervisor now captures the workspace read-only after the
// executor finishes and puts that capture in the auditor's prompt.
//
// The capture never writes: git runs with GIT_OPTIONAL_LOCKS=0, so `git status`
// cannot refresh the index, and untracked files are read, not staged.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface EvidencePacket {
  /** The prompt section body. */
  text: string;
  /** Changed (tracked) and new (untracked) files that were captured. */
  files: number;
  chars: number;
  /** True when the capture was cut to fit its budget. */
  truncated: boolean;
  /** How the workspace could be read: "git" | "listing" | "none". */
  source: "git" | "listing" | "none";
}

/** A new file's content is shown up to this many characters; longer files are cut. */
export const PER_FILE_CHARS = 4000;
/** At most this many new files are shown; the rest are listed by name only. */
export const MAX_FILE_CONTENTS = 40;
/** A file whose first bytes contain NUL is binary: named, never dumped. */
const BINARY_SNIFF_BYTES = 8000;

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", "dist", "build", ".next", ".cache", "target"]);
const MAX_OUTPUT_BYTES = 4_000_000;

async function git(workspace: string, args: string[]): Promise<string> {
  // safe.directory: git refuses a repository owned by another uid ("dubious
  // ownership"). A service running as root over the user's checkout hits this on
  // every user-owned workspace, and the capture then fell back to a bare listing —
  // which an OpenAI adjudicator rightly refused to treat as evidence (found live,
  // 2026-11-29). Trust exactly this directory; nothing else.
  const { stdout } = await execFileAsync(
    "git",
    ["-c", `safe.directory=${path.resolve(workspace)}`, "-c", "core.quotepath=false", ...args],
    {
    cwd: workspace,
    timeout: 20_000,
    maxBuffer: MAX_OUTPUT_BYTES,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

async function isBinary(file: string): Promise<boolean> {
  const handle = await fs.open(file, "r");
  try {
    const buf = Buffer.alloc(BINARY_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buf, 0, BINARY_SNIFF_BYTES, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

function clip(text: string, max: number): { text: string; cut: boolean } {
  return text.length <= max ? { text, cut: false } : { text: text.slice(0, max), cut: true };
}

async function readHead(file: string, maxChars: number): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    if (stat.size > 2_000_000) return `[${stat.size} bytes; too large to show]`;
    const buf = Buffer.alloc(Math.min(stat.size, maxChars * 4 + 16));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (buf.subarray(0, bytesRead).includes(0)) return `[binary, ${stat.size} bytes]`;
    const { text, cut } = clip(buf.subarray(0, bytesRead).toString("utf8"), maxChars);
    return text + (cut ? `\n[… cut at ${maxChars} characters of ${stat.size} bytes]` : "") + (stat.size > bytesRead ? `\n[… showing the first ${bytesRead} of ${stat.size} bytes]` : "");
  } finally {
    await handle.close();
  }
}

/** Top two levels of the workspace, for when there is no repository to ask. */
async function listing(workspace: string): Promise<string> {
  const out: string[] = [];
  let entries = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    let names: string[];
    try {
      names = (await fs.readdir(dir, { withFileTypes: true }))
        .filter((e) => !SKIP_DIRS.has(e.name))
        .map((e) => (e.isDirectory() ? e.name + "/" : e.name))
        .sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (entries >= 200 || out.join("\n").length > 4000) return;
      out.push(path.relative(workspace, path.join(dir, name)));
      entries += 1;
      if (name.endsWith("/") && depth < 2) await walk(path.join(dir, name), depth + 1);
    }
  };
  await walk(workspace, 1);
  return out.join("\n");
}

/** Capture what the executor changed, read-only. `maxChars` bounds the whole
 * section; the diff is shown first (it is the evidence), new files after it. */
export async function captureWorkspaceEvidence(opts: { workspace: string; maxChars: number }): Promise<EvidencePacket> {
  const { workspace, maxChars } = opts;
  try {
    await git(workspace, ["rev-parse", "--git-dir"]);
  } catch {
    // Not a repository (or no git): the listing is all there is.
    const text = await listing(workspace).catch(() => "");
    const body = "(The workspace is not a git repository, so there is no diff. Directory listing, two levels deep.)\n" + text;
    return { text: body, files: 0, chars: body.length, truncated: false, source: text ? "listing" : "none" };
  }

  const head: string[] = [];
  let truncated = false;
  let files = 0;
  const push = (s: string): void => {
    head.push(s);
  };

  let status = "";
  try {
    status = await git(workspace, ["status", "--porcelain=v1", "--untracked-files=all"]);
  } catch (err) {
    push(`(git status failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
  }
  const changed: string[] = [];
  const untracked: string[] = [];
  for (const line of status.split("\n")) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const file = line.slice(3);
    if (code === "??") untracked.push(file);
    else changed.push(`${code.trim() || "M"} ${file}`);
  }
  files = changed.length + untracked.length;

  push(`Repository: yes. Changes since HEAD (the state the executor started from): ${files} file(s).`);
  if (status.trim() === "") push("git status: clean — the executor changed nothing.");
  if (changed.length > 0) push("Modified / deleted:\n" + changed.map((c) => "  " + c).join("\n"));
  if (untracked.length > 0) push("New files:\n" + untracked.map((u) => "  " + u).join("\n"));

  const used = (): number => head.join("\n").length;
  // The diff of tracked changes is the evidence proper; it gets the first
  // three quarters of the budget, new files share what is left.
  const diffBudget = Math.max(Math.floor(maxChars * 0.75) - used(), 0);
  if (changed.length > 0 && diffBudget > 0) {
    try {
      const diff = await git(workspace, ["diff", "--no-color", "--no-ext-diff", "HEAD", "--"]);
      const { text, cut } = clip(diff.trimEnd(), diffBudget);
      push("Diff of tracked changes (git diff HEAD):\n" + (text || "(empty)"));
      truncated ||= cut;
    } catch (err) {
      push(`(git diff failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }

  if (untracked.length > 0) {
    push("Contents of new files:");
    let shown = 0;
    for (const file of untracked) {
      const full = path.join(workspace, file);
      if (shown >= MAX_FILE_CONTENTS || used() > maxChars - 200) {
        push(`  ${file}: [not shown — budget reached]`);
        truncated = true;
        continue;
      }
      try {
        const stat = await fs.stat(full);
        if (!stat.isFile()) {
          push(`  ${file}: [${stat.isDirectory() ? "directory" : "not a regular file"}]`);
          continue;
        }
        if (await isBinary(full)) {
          push(`  ${file}: [binary, ${stat.size} bytes]`);
          continue;
        }
        const remaining = maxChars - used() - 400;
        const body = await readHead(full, Math.max(Math.min(PER_FILE_CHARS, remaining), 200));
        push(`  --- ${file} (${stat.size} bytes) ---\n${body.split("\n").map((l) => "  " + l).join("\n")}`);
        shown += 1;
        truncated ||= body.includes("[… cut at");
      } catch (err) {
        push(`  ${file}: [could not be read: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}]`);
      }
    }
  }

  const text = head.join("\n");
  const { text: fitted, cut } = clip(text, maxChars + 2000);
  return { text: fitted, files, chars: fitted.length, truncated: truncated || cut, source: "git" };
}
