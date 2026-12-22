# Changelog

## [Unreleased]

- Timeout/abort bash errors now shape their partial output (carriage-return
  collapsing, head+tail truncation, full-output spill) instead of passing
  Pi's raw tail through.
- Codemode `structuredContent` carries the full collapsed output up to
  ~1 MiB (like stock Pi) while `content`/`details` stay on the shaped
  layer, with fields consistent within each layer.
- Spill files live in a private per-process directory (`0700`/`0600`,
  random names), removed on exit; `PI_DAILY_OUTPUT_DIR` overrides are not
  auto-cleaned.
- Shell-quoted paths in truncation hints; Pi ≥1.10.0 declared as a peer
  dependency.
- Edit fallback beyond Pi's built-in fuzzy matching: uniquely matching
  blocks that differ only in leading whitespace (tabs↔spaces/dropped
  indent, `newText` re-indented by the same mapping) or internal
  whitespace are applied via a synthesized exact match; duplicates and
  misses return occurrence lines / closest-line hints. Tool parameters
  and result shapes unchanged.
- CodeGraph lifecycle guard: repeated `codegraph status`/`sync` bash
  calls are skipped after the first per directory per session; first CLI
  explore per directory gets a one-time prefer-MCP tip. Searches via CLI
  are never blocked.
- Codemode scripts: undeclared shell variables (e.g. `${PIPESTATUS[0]}`)
  inside `tools.bash`/`tools.powershell` template literals are escaped in
  flight via a `tool_call` handler, instead of failing with `ReferenceError`
  before bash runs; `process.env.X`/`process.cwd()` become `${X}`/`${PWD}`.

## [0.1.0]

Initial release. Wraps Pi's built-in `bash`, `read`, `edit`, and `write`
tools with:

- bash: 300s default timeout, carriage-return collapsing (final results and
  live streaming updates), 1/3-head + 2/3-tail truncation with full-output
  spill files and `grep -n` / `sed -n` hints, elapsed-time notes, and
  actionable timeout hints.
- edit: line-numbered diff returned to the model.
- read: image results labeled with their file path.
- write: line/byte counts returned.
- all tools: cross-harness argument aliases and loud missing-argument errors.

The system prompt, Skills, and MCP tools are left untouched.
