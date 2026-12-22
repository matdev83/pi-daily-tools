import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	rmSync,
	readFileSync,
	readSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_LINES,
	type BashToolDetails,
	type BashToolInput,
	type EditToolInput,
	type ExtensionAPI,
	type ReadToolInput,
	type TruncationResult,
	type WriteToolInput,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { aliasArgs, requireArgs } from "./arguments.ts";
import { fixCodemodeScript } from "./codemode-fix.ts";
import { createCodegraphLifecycleGuard } from "./codegraph-guard.ts";
import {
	buildMissHint,
	locateEdits,
	normalizeToLf,
	occurrenceLines,
	stripBomText,
	type LocateEditsResult,
} from "./edit-fallback.ts";
import {
	collapseCarriageReturns,
	countLines,
	formatSeconds,
	truncateMiddle,
	truncateMiddleFromSlices,
	type ShapedOutput,
} from "./output.ts";

function envNumber(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const DEFAULT_TIMEOUT_S = envNumber("PI_DAILY_BASH_TIMEOUT", 300);
const MAX_TIMEOUT_S = 24 * 3600;
const MAX_OUTPUT_CHARS = Math.floor(envNumber("PI_DAILY_MAX_OUTPUT_CHARS", 12_000));
const EDIT_DIFF_CHARS = Math.floor(envNumber("PI_DAILY_EDIT_DIFF_CHARS", 2_500));
const OUTPUT_DIR_OVERRIDE = process.env.PI_DAILY_OUTPUT_DIR || undefined;

const IN_MEMORY_LOG_CAP_BYTES = 2 * 1024 * 1024;
const LARGE_LOG_EDGE_BYTES = 64 * 1024;

const PATH_ALIASES: Record<string, string> = {
	file_path: "path",
	filePath: "path",
	filename: "path",
	file: "path",
	absolute_path: "path",
};

const EDIT_FIELD_ALIASES: Record<string, string> = {
	old_string: "oldText",
	new_string: "newText",
	old_str: "oldText",
	new_str: "newText",
	old: "oldText",
	new: "newText",
};

let spillDirCache: string | undefined;

function spillDir(): string {
	if (spillDirCache) return spillDirCache;
	if (OUTPUT_DIR_OVERRIDE) {
		mkdirSync(OUTPUT_DIR_OVERRIDE, { recursive: true, mode: 0o700 });
		spillDirCache = OUTPUT_DIR_OVERRIDE;
	} else {
		spillDirCache = mkdtempSync(join(tmpdir(), "pi-daily-tools-"));
		const dir = spillDirCache;
		process.once("exit", () => {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup of this process's private spill directory.
			}
		});
	}
	return spillDirCache;
}

function spillCollapsedOutput(text: string): { path?: string; error?: string } {
	try {
		const path = join(spillDir(), `output-${randomUUID()}.log`);
		writeFileSync(path, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
		return { path };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function readFileSlice(path: string, start: number, length: number): Buffer {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.allocUnsafe(length);
		let offset = 0;
		while (offset < length) {
			const read = readSync(fd, buf, offset, length - offset, start + offset);
			if (read <= 0) break;
			offset += read;
		}
		return buf.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}

function decodeHeadSlice(path: string, length: number): string {
	const buf = readFileSlice(path, 0, length);
	return new TextDecoder().decode(buf, { stream: true });
}

function decodeTailSlice(path: string, size: number, length: number): string {
	const start = Math.max(0, size - length);
	const buf = readFileSlice(path, start, length);
	let from = 0;
	while (from < buf.length && (buf[from] & 0xc0) === 0x80) from++;
	return new TextDecoder().decode(buf.subarray(from));
}

interface ShapedBashOutput extends ShapedOutput {
	fullPath?: string;
	fullOutputError?: string;
	// Entire collapsed output when it was available in memory and complete
	// (never set on the partial-tail or >2MiB slice paths). Lets the
	// codemode-facing structured payload carry up to ~1MiB like stock Pi,
	// independent of the 12k model-facing shaping.
	fullCollapsedText?: string;
}

interface ShapeFromTextOptions {
	fullOutputError?: string;
	// True when `collapsed` is only Pi's truncated tail (no full-output file
	// available). The tail is partial by definition: it must never be spilled
	// or reported as the complete output.
	partial?: boolean;
	partialTotalLines?: number;
}

function shapeFromText(collapsed: string, options: ShapeFromTextOptions = {}): ShapedBashOutput {
	const { fullOutputError, partial, partialTotalLines } = options;

	if (partial) {
		const shaped = truncateMiddle(collapsed, MAX_OUTPUT_CHARS, undefined);
		return {
			...shaped,
			truncated: true,
			totalLines:
				partialTotalLines !== undefined && partialTotalLines > 0 ? partialTotalLines : shaped.totalLines,
			fullOutputError:
				fullOutputError ?? "Could not save the full output: pi truncated the output and no full-output file is available",
		};
	}

	if (collapsed.length <= MAX_OUTPUT_CHARS) {
		const totalLines = countLines(collapsed);
		const totalBytes = Buffer.byteLength(collapsed, "utf8");
		return {
			text: collapsed,
			truncated: false,
			totalLines,
			outputLines: totalLines,
			totalBytes,
			outputBytes: totalBytes,
			fullOutputError,
			fullCollapsedText: collapsed,
		};
	}

	const spill = spillCollapsedOutput(collapsed);
	if (spill.path) {
		const shaped = truncateMiddle(collapsed, MAX_OUTPUT_CHARS, spill.path);
		return { ...shaped, fullPath: spill.path, fullOutputError, fullCollapsedText: collapsed };
	}
	const shaped = truncateMiddle(collapsed, MAX_OUTPUT_CHARS, undefined);
	return {
		...shaped,
		fullCollapsedText: collapsed,
		fullOutputError: `Could not save the full output: ${spill.error ?? "unknown error"}`,
	};
}

function shapeFromFile(path: string, fallbackTotalLines?: number): ShapedBashOutput {
	const size = statSync(path).size;

	if (size <= IN_MEMORY_LOG_CAP_BYTES) {
		const raw = readFileSync(path, "utf8");
		const collapsed = collapseCarriageReturns(raw);
		if (collapsed.length <= MAX_OUTPUT_CHARS) {
			const totalLines = countLines(collapsed);
			const totalBytes = Buffer.byteLength(collapsed, "utf8");
			return {
				text: collapsed,
				truncated: false,
				totalLines,
				outputLines: totalLines,
				totalBytes,
				outputBytes: totalBytes,
				fullCollapsedText: collapsed,
			};
		}
		if (!raw.includes("\r")) {
			// Collapsing changed nothing; Pi's file already holds the exact text
			// the marker's line numbers refer to. No duplicate copy needed.
			const shaped = truncateMiddle(collapsed, MAX_OUTPUT_CHARS, path);
			return { ...shaped, fullPath: path, fullCollapsedText: collapsed };
		}
		const spill = spillCollapsedOutput(collapsed);
		if (spill.path) {
			const shaped = truncateMiddle(collapsed, MAX_OUTPUT_CHARS, spill.path);
			return { ...shaped, fullPath: spill.path, fullCollapsedText: collapsed };
		}
		const shaped = truncateMiddle(collapsed, MAX_OUTPUT_CHARS, undefined);
		return {
			...shaped,
			fullCollapsedText: collapsed,
			fullOutputError: `Could not save the full output: ${spill.error ?? "unknown error"}`,
		};
	}

	const headText = collapseCarriageReturns(decodeHeadSlice(path, LARGE_LOG_EDGE_BYTES));
	const tailText = collapseCarriageReturns(
		decodeTailSlice(path, size, LARGE_LOG_EDGE_BYTES),
	);
	// Only the 64 KiB edges are read; the line total comes from Pi's truncation
	// metadata (newline counts are invariant under carriage-return collapsing).
	const shaped = truncateMiddleFromSlices(headText, tailText, {
		limit: MAX_OUTPUT_CHARS,
		totalBytes: size,
		totalLines: fallbackTotalLines ?? 0,
		fullPath: path,
	});
	return { ...shaped, fullPath: path };
}

const SCRIPT_OUTPUT_LIMIT = 1024 * 1024;

interface ScriptPayload {
	output: string;
	truncated: boolean;
	path?: string;
	error?: string;
}

// Codemode scripts receive structuredContent instead of the model-facing text.
// Like stock Pi, that payload is deliberately larger (up to ~1MiB) than what
// the model sees; within this layer truncated/path/error always agree.
function scriptPayload(shaped: ShapedBashOutput, upstreamOutputEmpty: boolean): ScriptPayload {
	const full = shaped.fullCollapsedText;
	if (full === undefined) {
		return {
			output: shaped.text.replace(/\n+$/, ""),
			truncated: true,
			path: shaped.fullPath,
			error: shaped.fullPath ? undefined : shaped.fullOutputError,
		};
	}

	if (Buffer.byteLength(full, "utf8") <= SCRIPT_OUTPUT_LIMIT) {
		return { output: upstreamOutputEmpty ? "" : full.replace(/\n+$/, ""), truncated: false };
	}

	let path = shaped.fullPath;
	let error = shaped.fullOutputError;
	if (!path && !error) {
		const spill = spillCollapsedOutput(full);
		path = spill.path;
		if (!path) error = `Could not save the full output: ${spill.error ?? "unknown error"}`;
	}
	const shapedForScript = truncateMiddle(full, SCRIPT_OUTPUT_LIMIT, path);
	return { output: shapedForScript.text.replace(/\n+$/, ""), truncated: true, path, error };
}

function toTruncationResult(shaped: ShapedBashOutput): TruncationResult {
	return {
		content: shaped.text,
		truncated: shaped.truncated,
		truncatedBy: shaped.truncated ? "bytes" : null,
		totalLines: shaped.totalLines,
		totalBytes: shaped.totalBytes,
		outputLines: shaped.outputLines,
		outputBytes: shaped.outputBytes,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: MAX_OUTPUT_CHARS,
	};
}

type BashStructuredContent = {
	output: string;
	truncated: boolean;
	full_output_path?: string;
	full_output_error?: string;
	exit_code: number;
	wall_time_seconds: number;
};

interface ShownFooter {
	body: string;
	present: boolean;
	footer: string;
	path?: string;
	error?: string;
	totalLines?: number;
}

function parseShownFooter(outputPart: string): ShownFooter {
	const match = outputPart.match(/\n\n\[Showing (?:last|lines) [^\]]*\]\s*$/);
	if (!match || match.index === undefined) return { body: outputPart, present: false, footer: "" };
	const footer = match[0];
	const path = footer.match(/Full output: ([^\]]+)\]/)?.[1]?.trim();
	const errorText = footer.match(/Could not save the full output: ([^\]]+)\]/)?.[1]?.trim();
	const totalRaw = footer.match(/of ([\d,]+) lines/)?.[1];
	return {
		body: outputPart.slice(0, match.index),
		present: true,
		footer,
		path,
		error: errorText ? `Could not save the full output: ${errorText}` : undefined,
		totalLines: totalRaw ? Number(totalRaw.replace(/,/g, "")) : undefined,
	};
}

function capDiff(diff: string, limit: number): string {
	if (diff.length <= limit) return diff;
	let cut = diff.lastIndexOf("\n", limit);
	if (cut < limit / 2) cut = limit;
	return `${diff.slice(0, cut)}\n[... diff truncated at ${limit} chars; read the file for the rest]`;
}

function validateBashTimeout(timeout: number | undefined): number {
	if (timeout === undefined) return DEFAULT_TIMEOUT_S;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error(
			`bash: invalid timeout ${timeout}: pass a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`,
		);
	}
	if (timeout > MAX_TIMEOUT_S) {
		throw new Error(
			`bash: invalid timeout ${timeout}: pass a number of seconds no greater than ${MAX_TIMEOUT_S} (default ${DEFAULT_TIMEOUT_S}).`,
		);
	}
	return timeout;
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(
		Type.Number({
			description: `Timeout in seconds (optional; defaults to ${DEFAULT_TIMEOUT_S})`,
		}),
	),
});

function createDailyBashTool(cwd: string) {
	const base = createBashToolDefinition(cwd);

	return {
		...base,
		parameters: bashSchema,
		description:
			`Execute a bash command in the current working directory. Returns stdout and stderr with carriage-return progress updates collapsed to the final frame per line. ` +
			`Stdin is closed (non-interactive). Defaults to a ${DEFAULT_TIMEOUT_S}s timeout; pass timeout (seconds) for longer commands. ` +
			`Output over ${MAX_OUTPUT_CHARS} chars keeps the first 1/3 and last 2/3 and saves the full output to a file named in the result.`,
		promptSnippet: base.promptSnippet,
		promptGuidelines: [
			...(base.promptGuidelines ?? []),
			`Use bash with a larger timeout (seconds) for long builds or test suites; bash defaults to a ${DEFAULT_TIMEOUT_S}s timeout.`,
			"When bash output is truncated, search the saved full-output file named in the bash result with grep -n or sed -n instead of re-running the command.",
			"In codemode scripts, ${...} inside a bash template literal is interpolated by JavaScript before bash runs: escape shell variables as \\${...} (for example \\${PIPESTATUS[0]}) or use plain string concatenation; JavaScript has no PIPESTATUS or process global.",
		],
		prepareArguments(args: unknown) {
			const aliased = aliasArgs(args, {
				cmd: "command",
				script: "command",
				timeout_seconds: "timeout",
				timeoutSeconds: "timeout",
				timeout_sec: "timeout",
			});
			const out = (base.prepareArguments ? base.prepareArguments(aliased) : aliased) as Record<
				string,
				unknown
			>;
			if (typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout.trim())) {
				out.timeout = Number(out.timeout);
			}
			requireArgs("bash", out, { command: "string", timeout: "number of seconds" }, ["command"]);
			return out as BashToolInput;
		},
		async execute(
			toolCallId: string,
			params: BashToolInput,
			signal: AbortSignal | undefined,
			onUpdate: Parameters<typeof base.execute>[3],
			ctx: Parameters<typeof base.execute>[4],
		) {
			const timeout = validateBashTimeout(params.timeout);
			const startedAt = Date.now();

			const wrappedOnUpdate = onUpdate
				? (partial: NonNullable<Parameters<typeof onUpdate>[0]>) => {
						onUpdate({
							...partial,
							content: partial.content?.map((block) =>
								block.type === "text"
									? { ...block, text: collapseCarriageReturns(block.text) }
									: block,
							),
						});
					}
				: undefined;

			let result: Awaited<ReturnType<typeof base.execute>>;
			try {
				result = await base.execute(
					toolCallId,
					{ command: params.command, timeout },
					signal,
					wrappedOnUpdate,
					ctx,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				// Pi appends its status as the final "\n\n<status>" segment; classify on
				// that segment only, so lookalike text in the command output cannot
				// be mistaken for a timeout (or mask an abort).
				const separator = message.lastIndexOf("\n\n");
				const lastSegment = (separator === -1 ? message : message.slice(separator + 2)).trim();
				const isAbort = lastSegment.endsWith("Command aborted");
				const isTimeout = /^Command timed out after \d+(\.\d+)? seconds\b/.test(lastSegment);
				if (!isAbort && !isTimeout) throw error;

				// Shape the partial output the same way as successful results:
				// collapse \r frames, head+tail truncate, spill the full log.
				// The output above the status segment may itself end with Pi's
				// "[Showing ...]" truncation footer; when its file is readable we
				// shape from that, otherwise the visible tail is treated as
				// partial and never labeled as the full output.
				const outputPart = separator === -1 ? "" : message.slice(0, separator);
				const parsedFooter = parseShownFooter(outputPart);
				const collapsed = collapseCarriageReturns(parsedFooter.body);
				let shaped: ShapedBashOutput;
				if (parsedFooter.path && existsSync(parsedFooter.path)) {
					try {
						shaped = shapeFromFile(parsedFooter.path, parsedFooter.totalLines);
					} catch {
						shaped = shapeFromText(collapsed, {
							fullOutputError: parsedFooter.error,
							partial: parsedFooter.present,
							partialTotalLines: parsedFooter.totalLines,
						});
					}
				} else {
					shaped = shapeFromText(collapsed, {
						fullOutputError: parsedFooter.error,
						partial: parsedFooter.present,
						partialTotalLines: parsedFooter.totalLines,
					});
				}

				const bodyText = shaped.text.replace(/\n+$/, "");
				const base = bodyText ? `${bodyText}\n\n${lastSegment}` : lastSegment;
				if (isAbort) {
					throw new Error(`${base} (aborted by user or harness)`);
				}
				throw new Error(
					`${base}\nHint: re-run bash with a larger timeout (seconds) if the command genuinely needs longer, or add non-interactive flags (e.g. -y, --yes, --watchAll=false) if it may have waited for input.`,
				);
			}

			const detailsIn: BashToolDetails = result.details ?? {};
			const structured = result.structuredContent as BashStructuredContent | undefined;

			let body = "";
			for (const block of result.content) {
				if (block.type === "text") {
					body = block.text;
					break;
				}
			}
			let parsedExitCode: number | undefined;
			if (result.isError) {
				const exitMatch = body.match(/(?:^|\n\n)Command exited with code (\d+)\s*$/);
				if (exitMatch && exitMatch.index !== undefined) {
					parsedExitCode = Number(exitMatch[1]);
					body = body.slice(0, exitMatch.index);
				}
			}
			if (detailsIn.truncation?.truncated) {
				const parsedFooter = parseShownFooter(body);
				if (parsedFooter.present) {
					const pathOk = !detailsIn.fullOutputPath || parsedFooter.footer.includes(detailsIn.fullOutputPath);
					const errorOk = !detailsIn.fullOutputError || parsedFooter.footer.includes(detailsIn.fullOutputError);
					if (pathOk && errorOk) body = parsedFooter.body;
				}
			}

			const partialOptions: ShapeFromTextOptions = {
				fullOutputError: detailsIn.fullOutputError,
				partial: detailsIn.truncation?.truncated ?? false,
				partialTotalLines: detailsIn.truncation?.totalLines,
			};
			const builtinPath = detailsIn.fullOutputPath;
			let shaped: ShapedBashOutput;
			if (builtinPath && existsSync(builtinPath)) {
				try {
					shaped = shapeFromFile(builtinPath, detailsIn.truncation?.totalLines);
				} catch {
					shaped = shapeFromText(collapseCarriageReturns(body), partialOptions);
				}
			} else {
				shaped = shapeFromText(collapseCarriageReturns(body), partialOptions);
			}

			const wallSeconds = structured?.wall_time_seconds ?? (Date.now() - startedAt) / 1000;
			const exitCode = structured?.exit_code ?? parsedExitCode;

			let text = shaped.text.trim() === "" ? "(no output)" : shaped.text.replace(/\n+$/, "");
			const suffixes: string[] = [];
			if (result.isError && exitCode !== undefined) {
				suffixes.push(`Command exited with code ${exitCode}`);
			}
			if (wallSeconds >= 30) {
				suffixes.push(`(took ${formatSeconds(wallSeconds)})`);
			}
			if (suffixes.length > 0) {
				text += `\n\n${suffixes.join("\n")}`;
			}
			if (shaped.truncated && text.endsWith("]")) {
				text += "\n";
			}

			const details: BashToolDetails = { ...detailsIn, truncation: toTruncationResult(shaped) };
			if (shaped.fullPath) details.fullOutputPath = shaped.fullPath;
			else delete details.fullOutputPath;
			if (shaped.fullOutputError && !shaped.fullPath) details.fullOutputError = shaped.fullOutputError;
			else delete details.fullOutputError;

			let firstTextSeen = false;
			const content = result.content.map((block) => {
				if (block.type === "text" && !firstTextSeen) {
					firstTextSeen = true;
					return { ...block, text };
				}
				return block;
			});
			if (!firstTextSeen) content.unshift({ type: "text" as const, text });

			const payload = scriptPayload(shaped, structured?.output === "");
			const structuredContent: BashStructuredContent = {
				output: payload.output,
				truncated: payload.truncated,
				...(payload.path ? { full_output_path: payload.path } : {}),
				...(payload.error && !payload.path ? { full_output_error: payload.error } : {}),
				exit_code: exitCode ?? (result.isError ? 1 : 0),
				wall_time_seconds: wallSeconds,
			};

			return {
				...result,
				content,
				details,
				structuredContent,
			};
		},
	};
}

function createDailyReadTool(cwd: string) {
	const base = createReadToolDefinition(cwd);

	return {
		...base,
		description:
			`${base.description} Image results are labeled with their file path, e.g. "Image /path/to/file.png [image/png]".`,
		prepareArguments(args: unknown) {
			const aliased = aliasArgs(args, {
				...PATH_ALIASES,
				start_line: "offset",
				line: "offset",
				lines: "limit",
				max_lines: "limit",
			});
			const out = (base.prepareArguments ? base.prepareArguments(aliased) : aliased) as Record<
				string,
				unknown
			>;
			requireArgs(
				"read",
				out,
				{ path: "string", offset: "first line, 1-based", limit: "number of lines" },
				["path"],
			);
			return out as ReadToolInput;
		},
		async execute(
			toolCallId: string,
			params: ReadToolInput,
			signal: AbortSignal | undefined,
			onUpdate: Parameters<typeof base.execute>[3],
			ctx: Parameters<typeof base.execute>[4],
		) {
			const result = await base.execute(toolCallId, params, signal, onUpdate, ctx);
			if (result.isError) return result;
			// Only image results carry the "Read image file" label; a text file
			// whose contents happen to start with that string must pass through
			// untouched.
			const hasImage = result.content.some((block) => block.type === "image");
			if (!hasImage) return result;
			const label = typeof params.path === "string" ? params.path.replace(/^@/, "") : params.path;
			const rewrite = (text: string): string =>
				text.startsWith("Read image file [")
					? text.replace(/^Read image file \[/, () => `Image ${label} [`)
					: text;
			const content = result.content.map((block) =>
				block.type === "text" ? { ...block, text: rewrite(block.text) } : block,
			);
			let structuredContent = result.structuredContent;
			if (structuredContent && typeof structuredContent === "object" && !Array.isArray(structuredContent)) {
				const record = structuredContent as Record<string, unknown>;
				if (typeof record.note === "string") {
					structuredContent = { ...record, note: rewrite(record.note) };
				}
			}
			return { ...result, content, structuredContent };
		},
	};
}

function createDailyEditTool(cwd: string) {
	const base = createEditToolDefinition(cwd);

	return {
		...base,
		description:
			`${base.description} Returns the line-numbered diff of the changed lines so the edit can be verified without re-reading the file. If the exact text is not found, a uniquely matching block that differs only in leading or internal whitespace is located automatically; ambiguous or missing text fails with the closest matching lines.`,
		promptGuidelines: [
			...(base.promptGuidelines ?? []),
			"Inspect the diff returned by edit instead of re-reading the file to verify an edit.",
			"If edit cannot find the text, use the closest lines shown in the edit error to correct edits[].oldText instead of re-reading the whole file.",
		],
		prepareArguments(args: unknown) {
			let out = aliasArgs(args, PATH_ALIASES);
			out = aliasArgs(out, EDIT_FIELD_ALIASES);
			if (Array.isArray(out.edits)) {
				out.edits = out.edits.map((item: unknown) => aliasArgs(item, EDIT_FIELD_ALIASES));
			} else if (out.edits && typeof out.edits === "object") {
				// Single-object edits with alias keys: fold them before the built-in
				// prepareArguments wraps canonical single edits into an array.
				out.edits = aliasArgs(out.edits, EDIT_FIELD_ALIASES);
			}

			const prepared = (base.prepareArguments ? base.prepareArguments(out) : out) as unknown as Record<
				string,
				unknown
			>;
			if (Array.isArray(prepared.edits)) {
				prepared.edits = prepared.edits.map((item: unknown) =>
					aliasArgs(item, EDIT_FIELD_ALIASES),
				);
			}

			requireArgs(
				"edit",
				prepared,
				{ path: "string", edits: "list of {oldText, newText}" },
				["path", "edits"],
			);

			if (Array.isArray(prepared.edits)) {
				prepared.edits.forEach((item, index) => {
					const record =
						item && typeof item === "object" && !Array.isArray(item)
							? (item as Record<string, unknown>)
							: {};
					const missing = ["oldText", "newText"].filter((name) => record[name] === undefined);
					if (missing.length > 0) {
						throw new Error(
							`edit: edits[${index}] missing required argument${missing.length === 1 ? "" : "s"} ${missing
								.map((name) => `"${name}"`)
								.join(", ")}. edit takes: path (string, required), edits (list of {oldText, newText}, required).`,
						);
					}
				});
			}

			return prepared as EditToolInput;
		},
		async execute(
			toolCallId: string,
			params: EditToolInput,
			signal: AbortSignal | undefined,
			onUpdate: Parameters<typeof base.execute>[3],
			ctx: Parameters<typeof base.execute>[4],
		) {
			const enrichError = (error: Error, contentLf: string, located: LocateEditsResult): Error => {
				if (located.kind === "ready") return error;
				const parts = [error.message];
				if (located.kind === "ambiguous") {
					parts.push(
						`Occurrences at lines: ${located.occurrenceLines.join(", ")}. Add more surrounding context to make this edit unique.`,
					);
				} else {
					const failed = params.edits?.[located.editIndex];
					const hint = failed
						? buildMissHint(contentLf, normalizeToLf(failed.oldText), normalizeToLf(failed.newText))
						: undefined;
					if (hint) parts.push(hint);
				}
				return new Error(parts.join("\n\n"));
			};

			let result: Awaited<ReturnType<typeof base.execute>>;
			let matchedNote = "";
			try {
				result = await base.execute(toolCallId, params, signal, onUpdate, ctx);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const isNotFound = /Could not find (?:the exact text|edits\[\d+\]) in /.test(message);
				const isDuplicate = /Found \d+ occurrences of/.test(message);
				if ((!isNotFound && !isDuplicate) || signal?.aborted) throw error;

				const absPath = resolvePath(ctx?.cwd || cwd, params.path.replace(/^@/, ""));
				let contentLf: string;
				try {
					const raw = await withFileMutationQueue(absPath, () => readFile(absPath, "utf8"));
					contentLf = normalizeToLf(stripBomText(raw));
				} catch {
					throw error;
				}

				const located = locateEdits(contentLf, params.edits ?? []);
				if (isDuplicate) {
					const lines =
						located.kind === "ambiguous"
							? located.occurrenceLines
							: occurrenceLines(contentLf, normalizeToLf(params.edits?.[0]?.oldText ?? ""));
					throw new Error(
						lines.length > 0
							? `${message}\nOccurrences at lines: ${lines.join(", ")}. Add more surrounding context to make the text unique.`
							: message,
					);
				}
				if (located.kind !== "ready") {
					throw enrichError(error instanceof Error ? error : new Error(message), contentLf, located);
				}

				try {
					result = await base.execute(
						toolCallId,
						{
							path: params.path,
							edits: located.edits.map((e) => ({ oldText: e.oldText, newText: e.newText })),
						},
						signal,
						onUpdate,
						ctx,
					);
				} catch (retryError) {
					throw enrichError(
						retryError instanceof Error ? retryError : new Error(String(retryError)),
						contentLf,
						located,
					);
				}
				const labels = [
					...new Set(
						located.edits
							.filter((e) => e.tier === "indent" || e.tier === "whitespace")
							.map((e) => (e.tier === "indent" ? "leading-whitespace differences" : "whitespace differences")),
					),
				];
				if (labels.length > 0) matchedNote = `(matched after ignoring ${labels.join(" and ")})`;
			}
			if (result.isError) return result;
			const details = result.details as { diff?: string } | undefined;
			const diff = details?.diff ?? "";
			const count = params.edits?.length ?? 1;
			const originalBlock = result.content.find((block) => block.type === "text");
			const original =
				originalBlock?.type === "text"
					? originalBlock.text
					: `Edited ${params.path} (${count} replacement${count === 1 ? "" : "s"}).`;
			let text = diff ? `${original}\nChanged lines (- old, + new):\n${capDiff(diff, EDIT_DIFF_CHARS)}` : original;
			if (matchedNote) text += `\n${matchedNote}`;
			return {
				...result,
				content: [{ type: "text" as const, text }],
			};
		},
	};
}

function createDailyWriteTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);

	return {
		...base,
		description: `${base.description} Returns the number of lines and bytes written.`,
		prepareArguments(args: unknown) {
			const aliased = aliasArgs(args, {
				...PATH_ALIASES,
				contents: "content",
				text: "content",
				data: "content",
			});
			const out = (base.prepareArguments ? base.prepareArguments(aliased) : aliased) as Record<
				string,
				unknown
			>;
			requireArgs("write", out, { path: "string", content: "string" }, ["path", "content"]);
			return out as WriteToolInput;
		},
		async execute(
			toolCallId: string,
			params: WriteToolInput,
			signal: AbortSignal | undefined,
			onUpdate: Parameters<typeof base.execute>[3],
			ctx: Parameters<typeof base.execute>[4],
		) {
			const result = await base.execute(toolCallId, params, signal, onUpdate, ctx);
			if (result.isError) return result;
			const content = params.content ?? "";
			const lines = countLines(content);
			const bytes = Buffer.byteLength(content, "utf8");
			return {
				...result,
				content: [
					{
						type: "text" as const,
						text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes).`,
					},
				],
			};
		},
	};
}

export default function dailyTools(pi: ExtensionAPI) {
	const cwd = process.cwd();

	// Codemode scripts are JavaScript: a bash variable like ${PIPESTATUS[0]}
	// inside a tools.bash template literal is interpolated (and throws
	// ReferenceError) before bash ever sees it. Escape interpolations whose
	// root identifier the script never declares, so bash receives them
	// literally instead of the script dying in the sandbox.
	const codegraphGuard = createCodegraphLifecycleGuard();
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName === "codemode") {
			const input = event.input as { code?: unknown };
			if (typeof input?.code !== "string") return;
			const fixed = fixCodemodeScript(input.code);
			if (fixed !== input.code) input.code = fixed;
			return;
		}
		if (event.toolName !== "bash" && event.toolName !== "powershell") return;
		const input = event.input as { command?: unknown };
		if (typeof input?.command !== "string") return;
		const processed = codegraphGuard.processCommand(input.command, ctx.cwd || cwd);
		if (processed.command !== input.command) input.command = processed.command;
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "bash" && event.toolName !== "powershell") return;
		if (event.isError) return;
		const command = (event.input as { command?: unknown })?.command;
		if (typeof command !== "string" || !codegraphGuard.isExploreCommand(command)) return;
		if (!codegraphGuard.shouldTipExplore(ctx.cwd || cwd)) return;
		return {
			content: [
				...(event.content ?? []),
				{
					type: "text" as const,
					text: "[pi-daily-tools] Tip: prefer the codegraph_explore MCP tool when available; use CLI explore only when it is not in your tool list.",
				},
			],
		};
	});

	pi.registerTool(createDailyBashTool(cwd));
	pi.registerTool(createDailyReadTool(cwd));
	pi.registerTool(createDailyEditTool(cwd));
	pi.registerTool(createDailyWriteTool(cwd));
}
