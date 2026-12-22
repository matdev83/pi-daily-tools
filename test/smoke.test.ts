import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import dailyTools from "../extensions/daily-tools.ts";

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

interface CapturedTool {
	name: string;
	prepareArguments?: (args: unknown) => unknown;
	execute: (
		id: string,
		params: any,
		signal: AbortSignal | undefined,
		onUpdate: any,
		ctx: any,
	) => Promise<any>;
	[key: string]: unknown;
}

let tools = new Map<string, CapturedTool>();
let toolCallHandler: ((event: any, ctx: any) => any) | undefined;
let toolResultHandler: ((event: any, ctx: any) => any) | undefined;
let workdir = "";

function ctx() {
	return {
		cwd: workdir,
		model: undefined,
		thinkingLevel: undefined,
		sessionManager: {
			getSessionId: () => "smoke-session",
			getSessionFile: () => undefined,
		},
	};
}

before(() => {
	workdir = mkdtempSync(join(tmpdir(), "pi-daily-tools-smoke-"));
	const captured: CapturedTool[] = [];
	const fakePi = {
		registerTool: (tool: CapturedTool) => {
			captured.push(tool);
		},
		on: (event: string, handler: (event: any, ctx: any) => any) => {
			if (event === "tool_call") toolCallHandler = handler;
			if (event === "tool_result") toolResultHandler = handler;
		},
	};
	dailyTools(fakePi as any);
	tools = new Map(captured.map((tool) => [tool.name, tool]));
});

after(() => {
	// Temp dirs under the OS temp dir are left for the OS to clean up.
});

describe("registration", () => {
	it("registers read, bash, edit, and write overrides", () => {
		assert.deepEqual([...tools.keys()].sort(), ["bash", "edit", "read", "write"]);
	});

	it("keeps built-in prompt snippets for every overridden tool", () => {
		for (const name of ["bash", "edit", "read", "write"]) {
			const snippet = tools.get(name)?.promptSnippet;
			assert.equal(typeof snippet, "string", `${name} promptSnippet`);
			assert.ok((snippet as string).length > 0);
		}
	});
});

describe("codemode tool_call interception", () => {
	it("escapes undeclared shell variables in codemode bash templates in flight", () => {
		assert.equal(typeof toolCallHandler, "function");
		const event = {
			toolName: "codemode",
			toolCallId: "cm1",
			input: {
				code: 'const wt = "/tmp/wt"; await tools.bash({command: `cd ${wt} && git commit | tail -n 5; echo "exit:${PIPESTATUS[0]}"`});',
			},
		};
		toolCallHandler!(event, ctx());
		assert.ok(event.input.code.includes("cd ${wt}"), event.input.code);
		assert.ok(event.input.code.includes("\\${PIPESTATUS[0]}"), event.input.code);
	});

	it("ignores non-codemode tool calls and codemode inputs without a code string", () => {
		const other = { toolName: "bash", toolCallId: "x", input: { command: "echo ${PIPESTATUS}" } };
		toolCallHandler!(other, ctx());
		assert.equal(other.input.command, "echo ${PIPESTATUS}");

		const noCode = { toolName: "codemode", toolCallId: "y", input: {} as Record<string, unknown> };
		toolCallHandler!(noCode, ctx());
		assert.deepEqual(noCode.input, {});
	});
});

describe("codegraph lifecycle guard via handlers", () => {
	it("skips repeated codegraph status for the same cwd in flight", () => {
		const event = { toolName: "bash", toolCallId: "cg1", input: { command: "codegraph status" } };
		const eventCtx = { ...ctx(), cwd: "/tmp/cg-guard-cwd" };
		toolCallHandler!(event, eventCtx);
		assert.equal(event.input.command, "codegraph status");
		toolCallHandler!(event, eventCtx);
		assert.match(event.input.command, /already checked this session/);
	});

	it("appends a one-time MCP tip to the first CLI explore result per cwd", () => {
		assert.equal(typeof toolResultHandler, "function");
		const eventCtx = { ...ctx(), cwd: "/tmp/cg-tip-cwd" };
		const event = {
			toolName: "bash",
			toolCallId: "cg2",
			input: { command: "codegraph explore Foo" },
			content: [{ type: "text", text: "out" }],
			isError: false,
		};
		const patch = toolResultHandler!(event, eventCtx);
		assert.ok(patch?.content?.some((b: any) => b.type === "text" && /codegraph_explore/.test(b.text)), JSON.stringify(patch));
		assert.equal(toolResultHandler!(event, eventCtx), undefined);
	});
});

describe("bash", () => {
	it("advertises a 300s default timeout in the schema and description", () => {
		const bash = tools.get("bash")! as any;
		assert.match(bash.description, /Defaults to a 300s timeout/);
		assert.match(bash.parameters.properties.timeout.description, /defaults to 300/);
	});

	it("collapses carriage-return progress in the result", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute("t1", { command: `printf 'one\\rtwo\\nhello\\n'` }, undefined, undefined, ctx());
		const text = result.content[0].text as string;
		assert.ok(text.startsWith("two\nhello"), text);
		assert.equal(result.details.truncation.truncated, false);
		assert.equal(result.structuredContent.exit_code, 0);
	});

	it("accepts cross-harness aliases in prepareArguments", () => {
		const bash = tools.get("bash")!;
		assert.deepEqual(bash.prepareArguments?.({ cmd: "ls", timeoutSeconds: "30" }), {
			command: "ls",
			timeout: 30,
		});
	});

	it("throws a loud error when command is missing", () => {
		const bash = tools.get("bash")!;
		assert.throws(() => bash.prepareArguments?.({}), /bash: missing required argument "command"/);
	});

	it("rejects an invalid timeout", async () => {
		const bash = tools.get("bash")!;
		await assert.rejects(
			bash.execute("t2", { command: "true", timeout: 0 }, undefined, undefined, ctx()),
			/bash: invalid timeout 0/,
		);
	});

	it("shapes partial output on timeout: collapses \r frames and keeps the hint", async () => {
		const bash = tools.get("bash")!;
		await assert.rejects(
			bash.execute("tt1", { command: "seq 1 20000 | tr '\\n' '\\r'; printf 'progress\\n'; sleep 5", timeout: 1 }, undefined, undefined, ctx()),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.ok(!error.message.includes("\r"), JSON.stringify(error.message.slice(0, 200)));
				assert.ok(error.message.includes("progress"));
				assert.match(error.message, /Command timed out after 1 seconds/);
				assert.match(error.message, /larger timeout/);
				return true;
			},
		);
	});

	it("shapes partial output on timeout: head+tail truncates long output", async () => {
		const bash = tools.get("bash")!;
		await assert.rejects(
			bash.execute("tt2", { command: "seq 1 3000; sleep 5", timeout: 1 }, undefined, undefined, ctx()),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.ok(error.message.startsWith("1\n"), error.message.slice(0, 60));
				assert.match(error.message, /chars omitted \(lines \d+-\d+ of 3000\)/);
				assert.match(error.message, /Full output:/);
				assert.match(error.message, /Command timed out after 1 seconds/);
				return true;
			},
		);
	});

	it("shapes partial output on abort: collapses \r frames", async () => {
		const bash = tools.get("bash")!;
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 400);
		await assert.rejects(
			bash.execute("tt3", { command: "seq 1 20000 | tr '\\n' '\\r'; printf 'progress\\n'; sleep 5" }, controller.signal, undefined, ctx()),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.ok(!error.message.includes("\r"), JSON.stringify(error.message.slice(0, 200)));
				assert.ok(error.message.includes("progress"));
				assert.match(error.message, /Command aborted/);
				return true;
			},
		);
	});

	it("times out with an actionable hint", async () => {
		const bash = tools.get("bash")!;
		await assert.rejects(
			bash.execute("t3", { command: "sleep 5", timeout: 1 }, undefined, undefined, ctx()),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /Command timed out after 1 seconds/);
				assert.match(error.message, /larger timeout/);
				return true;
			},
		);
	});

	it("slices very large spilled logs from disk instead of loading them whole", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute("t5", { command: "seq 1 400000" }, undefined, undefined, ctx());
		const text = result.content[0].text as string;
		assert.ok(text.startsWith("1\n"), text.slice(0, 40));
		assert.ok(text.includes("400000"), text.slice(-120));
		assert.match(text, /large output \([^\)]*\) truncated/);
		const fullPath = result.details.fullOutputPath as string;
		assert.ok(fullPath && existsSync(fullPath), `full output path ${fullPath}`);
		assert.equal(result.structuredContent.truncated, true);
		assert.equal(result.structuredContent.full_output_path, fullPath);
		assert.ok(result.structuredContent.output.startsWith("1\n"));
		assert.equal(result.structuredContent.exit_code, 0);
		// Pi's totalLines counts the whole stream (verified against Pi 1.10.0
		// OutputAccumulator), so the marker must report the true line count.
		assert.match(text, /400000 lines/);
		assert.equal(result.details.truncation.totalLines, 400000);
	});

	it("labels over-2MiB \r-frame logs as large truncated output from slices", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute(
			"t5r",
			{ command: "seq 1 400000 | tr '\\n' '\\r'; printf 'final\\n'" },
			undefined,
			undefined,
			ctx(),
		);
		const text = result.content[0].text as string;
		assert.match(text, /large output \([^\)]*\) truncated/);
		assert.ok(text.endsWith("final"), text.slice(-80));
		assert.equal(result.structuredContent.truncated, true);
		assert.ok(!text.includes("\r"));
	});

	it("passes ANSI escapes through the >50KB spill path unchanged (same as Pi display)", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute(
			"t5ansi",
			{ command: "for i in $(seq 1 6000); do printf '\\033[31mRED\\033[0m\\n'; done" },
			undefined,
			undefined,
			ctx(),
		);
		const text = result.content[0].text as string;
		assert.ok(text.includes("\u001b[31mRED\u001b[0m"), JSON.stringify(text.slice(0, 80)));
		assert.ok(!text.includes("\uFFFD"));
	});

	it("decodes binary bytes on the >50KB spill path like Pi's display decoder", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute(
			"t5bin",
			{ command: "for i in $(seq 1 9000); do printf '\\xff\\xfeBIN\\n'; done" },
			undefined,
			undefined,
			ctx(),
		);
		const text = result.content[0].text as string;
		assert.ok(text.includes("BIN"));
		assert.ok(text.includes("\uFFFD"), JSON.stringify(text.slice(0, 80)));
	});

	it("keeps full structuredContent for codemode when pi-daily-tools truncates 12-50KB output pi left whole", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute("t6", { command: "seq 1 3000" }, undefined, undefined, ctx());
		const text = result.content[0].text as string;
		assert.equal(result.details.truncation.truncated, true);
		assert.ok(text.length <= 12000);
		// Script layer is not truncated at this size, so no spill path there;
		// the model-facing details layer still names its spill file.
		assert.equal(result.structuredContent.truncated, false);
		assert.ok(result.structuredContent.output.length > text.length);
		assert.ok(result.structuredContent.output.startsWith("1\n"));
		assert.ok(result.structuredContent.output.includes("3000"));
		assert.equal(result.structuredContent.full_output_path, undefined);
		assert.equal(result.structuredContent.full_output_error, undefined);
		assert.ok(result.details.fullOutputPath);
	});

	it("reports full untruncated structuredContent when \r-collapsing shrinks pi-spilled output under the limit", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute(
			"t7",
			{ command: 'for i in $(seq 1 20000); do printf "frame-%s\\r" "$i"; done; printf "\\nfinal\\n"' },
			undefined,
			undefined,
			ctx(),
		);
		assert.equal(result.isError, undefined);
		assert.equal(result.content[0].text, "frame-20000\nfinal");
		assert.equal(result.details.truncation.truncated, false);
		assert.equal(result.details.fullOutputPath, undefined);
		assert.equal(result.structuredContent.truncated, false);
		assert.equal(result.structuredContent.output, "frame-20000\nfinal");
		assert.equal(result.structuredContent.full_output_path, undefined);
	});

	it("preserves a non-zero exit with output in content, details, and structuredContent", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute("t8", { command: "printf 'oops\\n'; exit 3" }, undefined, undefined, ctx());
		assert.equal(result.isError, true);
		assert.ok(result.content[0].text.startsWith("oops\n"), result.content[0].text);
		assert.match(result.content[0].text, /Command exited with code 3$/);
		assert.equal(result.structuredContent.exit_code, 3);
		assert.equal(result.structuredContent.output, "oops");
		assert.equal(result.structuredContent.truncated, false);
	});

	it("preserves a non-zero exit with no output", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute("t9", { command: "exit 2" }, undefined, undefined, ctx());
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /\(no output\)/);
		assert.match(result.content[0].text, /Command exited with code 2$/);
		assert.equal(result.structuredContent.exit_code, 2);
		assert.equal(result.structuredContent.output, "");
	});

	it("does not strip stdout that merely ends like an exit-status line on success", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute(
			"t10",
			{ command: "printf 'done\\n\\nCommand exited with code 1\\n'" },
			undefined,
			undefined,
			ctx(),
		);
		assert.equal(result.isError, undefined);
		assert.equal(result.content[0].text, "done\n\nCommand exited with code 1");
		assert.equal(result.structuredContent.exit_code, 0);
	});

	it("streams collapsed live updates via onUpdate", async () => {
		const bash = tools.get("bash")!;
		const updates: any[] = [];
		const result = await bash.execute(
			"t11",
			{ command: "printf 'a\\rb\\n'; sleep 0.3; printf 'c\\n'" },
			undefined,
			(partial: any) => updates.push(partial),
			ctx(),
		);
		const partialTexts = updates.flatMap((update) =>
			(update.content ?? []).filter((block: any) => block.type === "text").map((block: any) => block.text as string),
		);
		assert.ok(partialTexts.length >= 1, "expected at least one streaming update with text");
		for (const text of partialTexts) assert.ok(!text.includes("\r"), JSON.stringify(text));
		assert.ok(partialTexts.some((text) => text.includes("b")), partialTexts.join(" | "));
		assert.equal(result.content[0].text, "b\nc");
	});

	it("classifies an abort after timeout-looking output as aborted, not timed out", async () => {
		const bash = tools.get("bash")!;
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 400);
		await assert.rejects(
			bash.execute(
				"t12",
				{ command: "printf 'Command timed out after 9 seconds\\n'; sleep 5" },
				controller.signal,
				undefined,
			ctx(),
			),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /Command aborted/);
				assert.ok(!error.message.includes("larger timeout"), error.message);
				return true;
			},
		);
	});

	it("collapses and head+tail truncates long output, spilling the full log", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute(
			"t4",
			{ command: "for i in $(seq 1 3000); do echo line-$i; done" },
			undefined,
			undefined,
			ctx(),
		);
		const text = result.content[0].text as string;
		assert.ok(text.startsWith("line-1\n"), text.slice(0, 60));
		assert.ok(text.includes("line-3000"), text.slice(-120));
		assert.match(text, /chars omitted \(lines \d+-\d+ of 3000\)/);
		assert.match(text, /grep -n PATTERN/);
		assert.equal(result.details.truncation.truncated, true);
		const fullPath = result.details.fullOutputPath as string;
		assert.ok(fullPath && existsSync(fullPath), `full output path ${fullPath}`);
		assert.match(readFileSync(fullPath, "utf8"), /line-1500/);
		// Codemode layer: full collapsed output (no truncation at this size),
		// even though the model-facing text above is head+tail truncated.
		assert.equal(result.structuredContent.truncated, false);
		assert.ok(result.structuredContent.output.includes("line-1500"));
		assert.ok(result.structuredContent.output.length > text.length);
		assert.equal(result.structuredContent.full_output_path, undefined);
	});

	it("caps the codemode structured payload at ~1MiB with a spill path beyond it", async () => {
		const bash = tools.get("bash")!;
		const result = await bash.execute("t6big", { command: "seq 1 200000" }, undefined, undefined, ctx());
		const text = result.content[0].text as string;
		assert.equal(result.details.truncation.truncated, true);
		assert.ok(text.length <= 12000, `model text length ${text.length}`);
		assert.equal(result.structuredContent.truncated, true);
		assert.ok(result.structuredContent.output.length <= 1024 * 1024, `script output length ${result.structuredContent.output.length}`);
		assert.ok(result.structuredContent.output.length > 900000);
		assert.ok(result.structuredContent.output.startsWith("1\n"));
		assert.ok(result.structuredContent.output.includes("200000"));
		assert.equal(result.structuredContent.full_output_path, result.details.fullOutputPath);
	});
});

describe("read", () => {
	it("leaves text files that start with the image label untouched", async () => {
		const file = join(workdir, "looks-like-image.txt");
		writeFileSync(file, "Read image file [text/plain]\nNOT AN IMAGE\n");
		const read = tools.get("read")!;
		const result = await read.execute("r0", { path: file }, undefined, undefined, ctx());
		const text = result.content[0].text as string;
		assert.ok(text.startsWith("Read image file [text/plain]\nNOT AN IMAGE"), text);
		assert.ok(!text.includes(`Image ${file}`), text);
	});

	it("does not expand $ patterns in image paths", async () => {
		const imagePath = join(workdir, "a_$&$$.png");
		writeFileSync(imagePath, PNG_1X1);
		const read = tools.get("read")!;
		const result = await read.execute("r2", { path: imagePath }, undefined, undefined, ctx());
		const textBlock = result.content.find((block: any) => block.type === "text");
		assert.ok(textBlock.text.startsWith(`Image ${imagePath} [`), textBlock.text);
		assert.ok(result.structuredContent.note.startsWith(`Image ${imagePath} [`), result.structuredContent.note);
	});

	it("labels image results with the file path", async () => {
		const imagePath = join(workdir, "pic.png");
		writeFileSync(imagePath, PNG_1X1);
		const read = tools.get("read")!;
		const result = await read.execute("r1", { path: imagePath }, undefined, undefined, ctx());
		const textBlock = result.content.find((block: any) => block.type === "text");
		assert.ok(textBlock.text.startsWith(`Image ${imagePath} [`), textBlock.text);
		assert.ok(result.content.some((block: any) => block.type === "image"));
	});

	it("throws a loud error when path is missing", () => {
		const read = tools.get("read")!;
		assert.throws(() => read.prepareArguments?.({}), /read: missing required argument "path"/);
	});
});

describe("ctx.cwd", () => {
	it("honors ctx.cwd over process.cwd() for bash, read, and edit", async () => {
		const sub = join(workdir, "sub");
		mkdirSync(sub, { recursive: true });
		writeFileSync(join(sub, "rel.txt"), "relative\n");
		const subCtx = { ...ctx(), cwd: sub };

		const bash = tools.get("bash")!;
		const pwd = await bash.execute("c1", { command: "pwd" }, undefined, undefined, subCtx);
		assert.equal((pwd.content[0].text as string).trim(), realpathSync(sub));

		const read = tools.get("read")!;
		const readResult = await read.execute("c2", { path: "rel.txt" }, undefined, undefined, subCtx);
		assert.ok((readResult.content[0].text as string).includes("relative"));

		const edit = tools.get("edit")!;
		await edit.execute(
			"c3",
			{ path: "rel.txt", edits: [{ oldText: "relative", newText: "RELATIVE" }] },
			undefined,
			undefined,
			subCtx,
		);
		assert.equal(readFileSync(join(sub, "rel.txt"), "utf8"), "RELATIVE\n");
	});
});

describe("edit", () => {
	it("keeps the public edit parameters identical to the built-in schema", () => {
		const edit = tools.get("edit")! as any;
		assert.deepEqual(Object.keys(edit.parameters.properties), ["path", "edits"]);
		assert.deepEqual(Object.keys(edit.parameters.properties.edits.items.properties), ["oldText", "newText"]);
	});

	it("applies tab-indented edits quoted with spaces via the indent fallback", async () => {
		const file = join(workdir, "go-like.txt");
		writeFileSync(file, "package x\n\nfunc f() {\n\tif ok {\n\t\treturn 1\n\t}\n}\n");
		const edit = tools.get("edit")!;
		const result = await edit.execute(
			"e-indent",
			{ path: file, edits: [{ oldText: "if ok {\n  return 1\n}", newText: "if ok {\n  return 2\n}" }] },
			undefined,
			undefined,
			ctx(),
		);
		const text = result.content[0].text as string;
		assert.match(text, /matched after ignoring/);
		assert.equal(readFileSync(file, "utf8"), "package x\n\nfunc f() {\n\tif ok {\n\t\treturn 2\n\t}\n}\n");
	});

	it("applies edits differing only in internal whitespace via the whitespace fallback", async () => {
		const file = join(workdir, "spacing.txt");
		writeFileSync(file, "a  =  1\nb=2\n");
		const edit = tools.get("edit")!;
		const result = await edit.execute(
			"e-ws",
			{ path: file, edits: [{ oldText: "a = 1\nb = 2", newText: "a = 10\nb = 20" }] },
			undefined,
			undefined,
			ctx(),
		);
		assert.match(result.content[0].text, /matched after ignoring/);
		assert.equal(readFileSync(file, "utf8"), "a = 10\nb = 20\n");
	});

	it("enriches duplicate errors with occurrence lines and applies nothing", async () => {
		const file = join(workdir, "dup.txt");
		writeFileSync(file, "same\nmiddle\nsame\n");
		const edit = tools.get("edit")!;
		await assert.rejects(
			edit.execute("e-dup", { path: file, edits: [{ oldText: "same", newText: "other" }] }, undefined, undefined, ctx()),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /Occurrences at lines: 1, 3/);
				return true;
			},
		);
		assert.equal(readFileSync(file, "utf8"), "same\nmiddle\nsame\n");
	});

	it("enriches not-found errors with the closest actual lines", async () => {
		const file = join(workdir, "hint.txt");
		writeFileSync(file, "package foo\n\nfunc handler() {\n\tstart := time.Now()\n\trun(ctx, start)\n\tfinish(start)\n}\n");
		const edit = tools.get("edit")!;
		await assert.rejects(
			edit.execute(
				"e-hint",
				{
					path: file,
					edits: [
						{
							oldText: "func handler() {\nstart := time.Now()\nrun(ctx, start)\nmissingLine()",
							newText: "func handler() {\nstart := time.Now()\nrun(ctx, start)\nextra()",
						},
					],
				},
				undefined,
				undefined,
				ctx(),
			),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /closest lines/i);
				assert.match(error.message, /3: func handler/);
				return true;
			},
		);
	});

	it("applies no edits when one edit in a batch cannot be located", async () => {
		const file = join(workdir, "atomic.txt");
		writeFileSync(file, "alpha\nbeta\n");
		const edit = tools.get("edit")!;
		await assert.rejects(
			edit.execute(
				"e-atomic",
				{
					path: file,
					edits: [
						{ oldText: "alpha", newText: "ALPHA" },
						{ oldText: "not present anywhere", newText: "x" },
					],
				},
				undefined,
				undefined,
				ctx(),
			),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /Could not find/);
				return true;
			},
		);
		assert.equal(readFileSync(file, "utf8"), "alpha\nbeta\n");
	});

	it("preserves CRLF endings when applying a fallback edit", async () => {
		const file = join(workdir, "crlf.txt");
		writeFileSync(file, "a = 1\r\nb = 2\r\n");
		const edit = tools.get("edit")!;
		await edit.execute(
			"e-crlf",
			{ path: file, edits: [{ oldText: "a = 1\nb=2", newText: "a = 10\nb = 20" }] },
			undefined,
			undefined,
			ctx(),
		);
		assert.equal(readFileSync(file, "utf8"), "a = 10\r\nb = 20\r\n");
	});

	it("caps the returned diff while preserving full details.diff", async () => {
		const file = join(workdir, "big.txt");
		const oldLines = Array.from({ length: 200 }, (_, i) => `line-${i} some content here to pad the diff`);
		writeFileSync(file, `${oldLines.join("\n")}\n`);
		const newText = Array.from({ length: 200 }, (_, i) => `changed-${i} some other content here`).join("\n");
		const edit = tools.get("edit")!;
		const result = await edit.execute("e-cap", { path: file, edits: [{ oldText: oldLines.join("\n"), newText }] }, undefined, undefined, ctx());
		const text = result.content[0].text as string;
		assert.ok(result.details.diff.length > 2500, `details diff length ${result.details.diff.length}`);
		assert.ok(text.includes("[... diff truncated at 2500 chars"), text.slice(-200));
		assert.ok(readFileSync(file, "utf8").startsWith("changed-0"));
	});

	it("returns the diff and writes the change", async () => {
		const file = join(workdir, "note.txt");
		writeFileSync(file, "alpha\nbeta\ngamma\n");
		const edit = tools.get("edit")!;
		const result = await edit.execute(
			"e1",
			{ path: file, edits: [{ oldText: "beta", newText: "BETA" }] },
			undefined,
			undefined,
			ctx(),
		);
		const text = result.content[0].text as string;
		assert.match(text, /Successfully replaced 1 block\(s\)/);
		assert.ok(text.includes("beta"), text);
		assert.ok(text.includes("BETA"), text);
		assert.equal(readFileSync(file, "utf8"), "alpha\nBETA\ngamma\n");
		assert.equal(typeof result.details.diff, "string");
	});

	it("normalizes single-edit aliases into edits[]", async () => {
		const file = join(workdir, "alias.txt");
		writeFileSync(file, "one\ntwo\n");
		const edit = tools.get("edit")!;
		const prepared = edit.prepareArguments?.({ file_path: file, old_string: "two", new_string: "TWO" }) as any;
		assert.deepEqual(prepared.edits, [{ oldText: "two", newText: "TWO" }]);
		await edit.execute("e2", prepared, undefined, undefined, ctx());
		assert.equal(readFileSync(file, "utf8"), "one\nTWO\n");
	});

	it("normalizes a single-object edits payload with alias keys", async () => {
		const file = join(workdir, "single.txt");
		writeFileSync(file, "red\nblue\n");
		const edit = tools.get("edit")!;
		const prepared = edit.prepareArguments?.({
			file_path: file,
			edits: { old_string: "blue", new_string: "BLUE" },
		}) as any;
		assert.deepEqual(prepared.edits, [{ oldText: "blue", newText: "BLUE" }]);
		await edit.execute("e3", prepared, undefined, undefined, ctx());
		assert.equal(readFileSync(file, "utf8"), "red\nBLUE\n");
	});

	it("throws a loud error for an edit item missing newText", () => {
		const edit = tools.get("edit")!;
		assert.throws(
			() => edit.prepareArguments?.({ path: "x.txt", edits: [{ oldText: "a" }] }),
			/edit: edits\[0\] missing required argument "newText"/,
		);
	});
});

describe("write", () => {
	it("returns line and byte counts", async () => {
		const file = join(workdir, "written.txt");
		const write = tools.get("write")!;
		const result = await write.execute("w1", { path: file, content: "l1\nl2\n" }, undefined, undefined, ctx());
		assert.match(result.content[0].text, /Wrote .* \(2 lines, 6 bytes\)\./);
		assert.equal(readFileSync(file, "utf8"), "l1\nl2\n");
	});
});
