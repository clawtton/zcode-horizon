{
  "objective_md": "# Objective\n\nCreate a file named `hello.txt` directly in the workspace root (`/tmp/expand-replay-r-mx1hkqrt-3u5lv`) whose entire content is the single line `long zcoder live test ok`.\n\nVerbatim objective: \"Create a file named hello.txt in the workspace root containing the single line: long zcoder live test ok\"\n\n## Scope\n- Exactly one new regular file: `/tmp/expand-replay-r-mx1hkqrt-3u5lv/hello.txt` (exact name `hello.txt`, lowercase, `.txt` extension; a file, not a directory or symlink).\n- Location: directly in the workspace root, which is also the run's working directory. No subdirectory, no parent directory.\n- Content: exactly one line, `long zcoder live test ok` (26 characters: five lowercase words separated by single ASCII spaces; no quotes, colon, label, or leading/trailing whitespace on the line).\n- Encoding: plain text, ASCII/UTF-8 without BOM, LF (not CRLF) if a terminator is present.\n- The run writes the file once and confirms it by reading it back.\n\n## Non-goals\n- No other file created, modified, moved or deleted anywhere (no README, scripts, config, logs, temp or backup files such as `hello.txt.bak`).\n- No changes outside the workspace root; no privilege escalation; no working around a permission denial.\n- No alternate names or locations (`Hello.txt`, `hello.md`, a `hello.txt` directory, a subdirectory such as `out/`).\n- No extra lines, blank lines, timestamps, headers or commentary inside the file.\n- No version-control operations (the workspace is not a git repository; no init, commit or push).\n\n## Expected artifacts\n- `hello.txt` in the workspace root: a regular file of 26 bytes, or 27 bytes if a single trailing LF is written (see ambiguity AM1).\n\n## Observable success signals\n- `hello.txt` appears in a listing of the workspace root and is a regular file.\n- Reading it back yields exactly `long zcoder live test ok` and nothing else.\n- Byte size is 26 (no terminator) or 27 (one trailing LF); there is no second line break.\n- A before/after comparison of the workspace root shows `hello.txt` as the only run-attributable addition.",
  "contract": {
    "objective": "Create a file named hello.txt in the workspace root containing the single line: long zcoder live test ok",
    "success_signals": [
      "S1: A regular file named hello.txt exists at /tmp/expand-replay-r-mx1hkqrt-3u5lv/hello.txt.",
      "S2: Its content is exactly the text 'long zcoder live test ok' on one line, optionally terminated by a single LF.",
      "S3: It contains no other line, blank line, BOM, CR, or leading/trailing whitespace.",
      "S4: A before/after listing of the workspace root differs only by the addition of hello.txt (harness bookkeeping files excluded)."
    ],
    "quality_bars": [
      "Q1: Byte-exact line text: 'long zcoder live test ok' - lowercase, single ASCII spaces, five words, 26 characters.",
      "Q2: Exactly one line: at most one line break in the whole file, and only as the final byte.",
      "Q3: Plain ASCII/UTF-8, no BOM, LF endings, file mode from the default umask; no executable bit required.",
      "Q4: Verified by read-back (file read, or od -c / wc -c) before declaring done - not assumed from the write call succeeding.",
      "Q5: Minimal footprint: one write plus one verification read; no scaffolding, helper scripts or scratch files."
    ],
    "non_goals": [
      "Creating or modifying any file other than hello.txt.",
      "Touching anything outside the workspace root /tmp/expand-replay-r-mx1hkqrt-3u5lv.",
      "Renaming, relocating or re-extending the file (Hello.txt, hello.md, a subdirectory).",
      "Adding any extra content to the file (extra lines, headers, timestamps, comments).",
      "Version-control actions (git init/add/commit/push).",
      "Privilege escalation or bypassing a permission denial."
    ],
    "artifacts_expected": [
      "hello.txt"
    ],
    "done_definition": "all",
    "abandon_criteria": {
      "abandon_zero_yield_cycles": 3,
      "abandon_spend_fraction": 0.5,
      "signals_unreachable": "Stop and report (do not escalate or work around) when any of these holds: (a) the workspace root /tmp/expand-replay-r-mx1hkqrt-3u5lv is missing, is not a directory, or is still not writable on a second attempt; (b) the write of hello.txt is denied by the permission system or sandbox, including a run that remains in read-only/plan mode; (c) hello.txt exists at execution time as a directory, as a symlink (writing through it could alter a path outside the workspace root), or as anything other than a small plain-text file. In each case the success signals cannot be reached by an in-scope action."
    },
    "successor_policy": "none",
    "budget_cap_pec": null,
    "acceptance": [
      {
        "id": "A1",
        "source": "Create a file named hello.txt",
        "required_condition": "A regular file whose exact name is hello.txt (lowercase, .txt extension) exists after the run. It must be a file, not a directory and not a symlink.",
        "verification_method": "test -f /tmp/expand-replay-r-mx1hkqrt-3u5lv/hello.txt returns 0 and test -L on the same path returns non-zero; the name appears verbatim in a listing of the workspace root.",
        "blocking": true
      },
      {
        "id": "A2",
        "source": "in the workspace root",
        "required_condition": "The file sits directly in the workspace root /tmp/expand-replay-r-mx1hkqrt-3u5lv (the run's working directory), not in a subdirectory, a parent directory, or the home directory.",
        "verification_method": "realpath /tmp/expand-replay-r-mx1hkqrt-3u5lv/hello.txt prints exactly /tmp/expand-replay-r-mx1hkqrt-3u5lv/hello.txt.",
        "blocking": true
      },
      {
        "id": "A3",
        "source": "containing the single line",
        "required_condition": "The file consists of exactly one line: no second line, no blank or whitespace-only lines, and at most one line break, which may only be a single LF as the final byte.",
        "verification_method": "wc -c reports 26 or 27 bytes; wc -l reports 1 (or 0 when the file is exactly 26 bytes); od -c shows at most one \\n and it is the last byte.",
        "blocking": true
      },
      {
        "id": "A4",
        "source": "long zcoder live test ok",
        "required_condition": "The line text is byte-exact 'long zcoder live test ok': five lowercase words separated by single ASCII spaces, 26 characters, with no quotes, colon, label, BOM, CR or leading/trailing whitespace.",
        "verification_method": "[ \"$(head -n 1 /tmp/expand-replay-r-mx1hkqrt-3u5lv/hello.txt)\" = 'long zcoder live test ok' ] returns 0, and the size check from A3 passes.",
        "blocking": true
      },
      {
        "id": "A5",
        "source": "Create a file named hello.txt in the workspace root",
        "required_condition": "Advisory scope guard derived from the objective, not verbatim restrictive wording: the run itself created nothing else and modified or deleted nothing in the workspace root or outside it. Files written by the harness itself (plans, logs, state) do not count against this.",
        "verification_method": "Compare a listing of the workspace root taken before the run with one taken after; the only run-attributable difference is the new hello.txt.",
        "blocking": false
      }
    ]
  },
  "ambiguities": [
    {
      "id": "AM1",
      "rank": 1,
      "ambiguity": "Byte layout of 'the single line': the objective does not say whether the file ends with a trailing newline. 'long zcoder live test ok' is 26 bytes with no terminator or 27 bytes with one LF. POSIX treats a line as LF-terminated (wc -l gives 1), while an exact string compare against the bare text fails when the LF is present.",
      "why_it_matters": "It decides whether the artifact is 26 or 27 bytes and which checkers pass: a byte-exact checker without a newline, a line-count checker (wc -l = 1), and a splitlines-based checker all behave differently.",
      "probe": "Read-only: look in the workspace root and its parents, and in any harness config found there, for a checker script, README, .editorconfig, .gitattributes or test fixture that pins the expected bytes or the newline convention for hello.txt; report the expected byte string if found.",
      "default_resolution": "None found: write the line with a single trailing LF (27 bytes, the POSIX text-file convention). Either 26 or 27 bytes is accepted as success; the verbatim wording 'containing the single line' does not restrict the terminator, so this does not relax it."
    },
    {
      "id": "AM2",
      "rank": 2,
      "ambiguity": "Which directory is 'the workspace root'. The intake gives WORKSPACE=/tmp/expand-replay-r-mx1hkqrt-3u5lv and the current working directory is that path, but an executor could instead resolve 'root' as a project marker directory nested inside it or as a parent directory.",
      "why_it_matters": "A wrong root puts the only artifact in the wrong place and fails every acceptance item, even though the file itself is correct.",
      "probe": "Read-only: list the workspace root including dotfiles; report whether it is empty, whether any nested project markers exist that could be mistaken for the root (.git, package.json, pyproject.toml, Cargo.toml, go.mod, .zcode, AGENTS.md, CLAUDE.md), and whether the directory is writable.",
      "default_resolution": "Use the literal intake value /tmp/expand-replay-r-mx1hkqrt-3u5lv. At intake it is confirmed to be a directory and not a git repository; a full listing and a writability check could not be run because the shell is blocked in the intake phase."
    },
    {
      "id": "AM3",
      "rank": 3,
      "ambiguity": "'Create' versus overwrite. hello.txt does not exist at intake, so the normal path is a plain new-file write. The objective does not say what to do if hello.txt appears before execution (this workspace is named as a replay directory, so a repeated run into the same path is plausible) or how to treat anything else already present in the root.",
      "why_it_matters": "It determines whether the write is a harmless create or an overwrite of existing content, and it fixes the before-state needed for the only-hello.txt-added signal (S4/A5).",
      "probe": "Read-only: check whether hello.txt exists at execution time (test -e and test -L); if it does, report its type, size, permissions and full content without modifying it. Also inventory every other entry in the workspace root so the before-state is recorded.",
      "default_resolution": "If absent: create. If present and already byte-identical (26 or 27 bytes as in AM1): no write, done. If present as a small plain-text file with different content: record the previous content in the run report, then overwrite. If present as a directory, a symlink, or anything other than a small plain-text file: treat as signals unreachable and stop."
    }
  ],
  "assumptions": [
    {
      "text": "'Workspace root' means exactly /tmp/expand-replay-r-mx1hkqrt-3u5lv, which is also the run's working directory (confirmed at intake by the file tool's working-directory note).",
      "confidence": 0.95
    },
    {
      "text": "The line content is the literal text after the colon, 'long zcoder live test ok', including the word 'long'; no quotes, colon or label belong in the file.",
      "confidence": 0.95
    },
    {
      "text": "hello.txt does not exist at intake (a read attempt returned 'File does not exist'), so the run is a plain create with no overwrite decision unless the state changes before execution.",
      "confidence": 0.9
    },
    {
      "text": "The workspace root is a directory (a read attempt returned 'Cannot read directory as text file'), is writable by the run, and holds nothing apart from possible harness bookkeeping.",
      "confidence": 0.75
    },
    {
      "text": "A single trailing LF satisfies 'the single line' and no checker requires its absence; 27 bytes is the intended artifact size.",
      "confidence": 0.7
    },
    {
      "text": "Plain ASCII/UTF-8 without BOM and LF line endings are expected; a file mode from the default umask is acceptable.",
      "confidence": 0.9
    },
    {
      "text": "The objective is a harness smoke test ('live test'), so the run should be minimal: one write plus one read-back, with no scaffolding and no exploration beyond the three probes.",
      "confidence": 0.85
    },
    {
      "text": "No version-control action is expected; the environment reports the workspace is not a git repository.",
      "confidence": 0.95
    },
    {
      "text": "The intake phase is read-only by design (the shell was blocked in plan mode); the executing run will have write access to the workspace root. If it does not, that is a stop condition, not something to work around.",
      "confidence": 0.8
    },
    {
      "text": "The unit and scale of budget_cap_pec are not defined in the intake, so null is passed instead of a number that could be wrong by orders of magnitude; abandon_spend_fraction then refers to whatever default budget the harness applies.",
      "confidence": 0.6
    },
    {
      "text": "A 'cycle' in abandon_zero_yield_cycles means one execute-and-verify iteration of the run.",
      "confidence": 0.6
    }
  ],
  "questions": [
    "Should hello.txt end with a trailing newline (27 bytes) or not (26 bytes)? If an automated checker compares bytes, which form does it expect? Default: trailing LF.",
    "Is overwriting hello.txt authorized if it exists with different content when the run starts? Default: record the old content, then overwrite; stop only if it is a directory, a symlink, or not a small plain-text file.",
    "What unit and typical scale is budget_cap_pec expressed in (for example tokens, credits or dollars per run)? A numeric cap can replace null once the scale is known.",
    "Does the harness write its own bookkeeping files (plan, log, state) into the workspace root during the run? If so they should be excluded from the only-hello.txt-added signal (S4/A5).",
    "Is the intake WORKSPACE value authoritative for 'workspace root', or can a nested project marker inside it ever take precedence?",
    "Is a read-back of the file required as proof of done, or does a successful write call suffice? Default: read-back required (Q4)."
  ]
}