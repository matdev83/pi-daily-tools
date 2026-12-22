# pi-daily-tools

A general-purpose [Pi](https://pi.dev) extension inspired by
[Hugging Face's Oppi](https://github.com/huggingface/oppi), keeping only the
tool-feedback improvements that generalize beyond benchmark sandboxes.

It overrides the built-in `bash`, `read`, `edit`, and `write` tools by
**wrapping Pi's own tool definitions** (`createBashToolDefinition()` etc.) and
reshaping their results. Execution, shell resolution, session-environment
injection, process-group cleanup, TUI rendering, and `structuredContent` all
stay Pi's. It never touches `before_agent_start` or the system prompt, so
Skills, `AGENTS.md`, custom tools, and MCP tools are unaffected.

## Failure modes addressed

Two recurring agent failure classes are absorbed in flight, without changing
any tool's public parameters:

- **Edit text not found verbatim.** Models frequently quote `oldText` with
  different leading whitespace (spaces where the file uses tabs, dropped
  indentation) or different internal spacing, and stock `edit` fails with
  `Could not find the exact text…`. The wrapper locates uniquely matching
  blocks that differ only in leading/internal whitespace and applies them via
  a synthesized exact match re-delegated to Pi; ambiguous or missing text
  returns occurrence lines and closest-line hints instead of a bare error.
- **Codemode template-literal interpolation of shell variables.** In
  codemode scripts, `` `${PIPESTATUS[0]}` `` inside a `tools.bash` template
  literal is interpolated by JavaScript before bash runs and dies with
  `ReferenceError: PIPESTATUS is not defined` — the bash call never happens.
  The wrapper rewrites such scripts in flight (see the Codemode note under
  Configuration), so bash receives the literal expansion and the script
  completes in the same round trip.

## What it changes (against Pi 1.10.0 built-ins)

| Tool  | Stock Pi behaviour | With pi-daily-tools |
|-----|--------------------|---------------------|
| bash | Optional timeout, tail-only truncation at 50 KB / 2000 lines, raw `\r` progress output | **300s default timeout** (per-call override), **`\r` progress collapsed** to the final frame per line (including live `onUpdate` streaming), **1/3 head + 2/3 tail truncation** to ~12,000 chars with an omission marker naming the omitted line range, full output saved to a file with `grep -n` / `sed -n` lookup hints, elapsed-time note on slow (≥30s) commands, timeout errors gain a hint to re-run with a larger timeout or non-interactive flags |
| edit | Returns `"Successfully replaced N block(s)…"` (diff only shown in the TUI); fails when `oldText` isn't found verbatim | Returns Pi's line-numbered **diff** of the changed lines, capped at 2,500 chars. When Pi's exact/unicode/trailing-whitespace matching fails, uniquely matching blocks that differ only in **leading whitespace** (tabs↔spaces, dropped indent — with `newText` re-indented by the same mapping) or **internal whitespace** are located and applied via a synthesized exact match re-delegated to Pi; ambiguous/missing text fails with occurrence lines and closest-line hints instead of a bare error. Public parameters and result shapes are unchanged |
| read | Image results labeled `Read image file [image/png]` | Image results labeled with the path: `Image /path/to/file.png [image/png]` |
| write | Returns `"Successfully wrote to …"` | Returns line and byte counts: `Wrote path (N lines, M bytes).` |
| all  | Strict schema errors; no argument aliases | Cross-harness aliases (`cmd`, `file_path`, `old_string`, `timeoutSeconds`, …) folded in `prepareArguments`, and **loud missing-argument errors** listing every expected parameter plus any unknown arguments |

Deliberately *not* copied from Oppi: replacing the system prompt, disabling
streaming updates, keeping background daemons alive after timeout, and
Linux-`/proc`-only process handling. Pi's built-in bash already closes stdin,
spawns in its own process group, kills the group on timeout/abort, streams
throttled updates, and spills full output to a temp file — this extension
builds on all of that instead of reimplementing it.

## Configuration

Environment variables (all optional):

| Variable | Default | Meaning |
|----------|---------|---------|
| `PI_DAILY_BASH_TIMEOUT` | `300` | Default bash timeout in seconds |
| `PI_DAILY_MAX_OUTPUT_CHARS` | `12000` | Character budget for shaped bash output (head + tail + marker) |
| `PI_DAILY_EDIT_DIFF_CHARS` | `2500` | Max diff characters returned by `edit` |
| `PI_DAILY_OUTPUT_DIR` | per-process private dir under the system temp dir | Directory for full-output spill files this extension writes (created `0700`, files `0600` with random names). The default per-process directory is deleted on exit; a directory set here is never cleaned up automatically — prune it yourself. |

Bash output handling in detail:

- Output ≤ the character budget: returned in full, with `\r` frames collapsed.
- Output over budget but within Pi's own limits: collapsed, then head/tail
  truncated; the full *collapsed* output is saved under `PI_DAILY_OUTPUT_DIR`
  and named in the marker and in `details.fullOutputPath`.
- Output Pi already spilled to its temp file (≤2 MiB): read back, collapsed,
  and shaped the same way. When collapsing changed the text, a private
  collapsed copy is saved and the marker points to it, so line numbers in
  the marker match `grep -n` on that file; when it changed nothing, the
  marker points at Pi's file directly.
- Very large spilled logs (>2 MiB): only the first and last 64 KiB are read
  from disk — the whole log is never loaded into memory — and the marker
  points at Pi's raw full-output file with a `grep -n` hint.

Codemode note: scripts receive `structuredContent` instead of the model-facing
text. Like stock Pi, that payload carries the full `
`-collapsed output up to
~1 MiB (head+tail with a spill path beyond it), even when the model-facing
text was truncated to 12,000 chars; `content`/`details` remain the shaped
layer. The fields within each layer (`truncated`, paths, errors) always agree.
In-flight codemode repair: a `tool_call` handler rewrites codemode scripts
before execution, escaping undeclared shell variables (e.g.
`${PIPESTATUS[0]}`) inside `tools.bash`/`tools.powershell` template literals
so bash receives them literally instead of the script dying with
`ReferenceError` in the sandbox (`process.env.X`/`process.cwd()` are rewritten
to `${X}`/`${PWD}` likewise). Declared variables and sandbox globals are
left untouched.

CodeGraph lifecycle guard: repeated `codegraph status`/`sync` invocations
in bash/powershell calls are skipped after the first per directory per
session (a live watcher maintains the index), and the first CLI
`codegraph explore`-family call per directory appends a one-time tip to
prefer the `codegraph_explore` MCP tool when available. Searches are never
blocked.

## Install

Try it for one invocation:

```bash
pi -e ./extensions/daily-tools.ts
# or, as a package from this directory:
pi -e .
```

Install persistently:

```bash
pi install git:github.com/matdev83/pi-daily-tools
# or from a local checkout:
pi install ./path/to/pi-daily-tools
```

Or copy the single entry file into a Pi extensions directory
(`~/.pi/agent/extensions/` globally, `.pi/extensions/` per-project) — note
the entry imports `./output.ts` and `./arguments.ts`, so copy the whole
`extensions/` directory.

Requires Pi ≥ 1.10.0 (uses `create*ToolDefinition()` factories,
`BashToolDetails`/`TruncationResult` shapes, and `structuredContent`).

## Development

```bash
npm install   # dev-only: pi-coding-agent + typebox for types/tests; the host provides both at runtime
npm run typecheck
npm test      # unit tests for output shaping + argument handling, and a smoke test that drives the real built-in tools through the wrappers
```

## Contributions

This is a personal side project. The `main` branch is protected: direct pushes,
force pushes, and deletions are blocked, changes land through pull requests,
and only the maintainer merges. Forks and pull requests are welcome as
proposals, but they are reviewed and merged at the maintainer's discretion —
please don't expect a guaranteed review timeline.

Please report vulnerabilities privately via GitHub's "Report a vulnerability"
button (Security → Advisories) rather than opening a public issue.

## Automation

- **Dependabot**: weekly, grouped minor/patch updates for development
  dependencies (`.github/dependabot.yml`), plus security-update PRs.
- **CodeQL code scanning**: GitHub-managed default setup (no workflow file
  to maintain), on the TypeScript sources.
- **Secret scanning** with push protection on all public pushes.
- **CodeRabbit**: automatic reviews on pull requests into `main`, tuned by
  [`.coderabbit.yaml`](.coderabbit.yaml). Free for public repositories:
  install the CodeRabbit GitHub App on this repository via
  [app.coderabbit.ai/settings/repositories](https://app.coderabbit.ai/settings/repositories)
  to activate (subject to free-plan review rate limits). Alternatively,
  comment `@coderabbitai review` on any PR.

## License

MIT — see [LICENSE](LICENSE).
