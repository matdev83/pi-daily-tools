import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildMissHint,
	locateEdits,
	normalizeForMatch,
	normalizeToLf,
	occurrenceLines,
	stripBomText,
} from "../extensions/edit-fallback.ts";

describe("normalizeToLf / stripBomText", () => {
	it("normalizes CRLF and lone CR to LF", () => {
		assert.equal(normalizeToLf("a\r\nb\rc\n"), "a\nb\nc\n");
	});

	it("strips a leading BOM only", () => {
		assert.equal(stripBomText("\uFEFFabc"), "abc");
		assert.equal(stripBomText("a\uFEFFbc"), "a\uFEFFbc");
	});
});

describe("normalizeForMatch", () => {
	it("maps typographic quotes, dashes, and spaces to ASCII, preserving length", () => {
		const input = "‘a’ “b” – — ×";
		const output = normalizeForMatch(input);
		assert.equal(output, "'a' \"b\" - - ×");
		assert.equal(output.length, input.length);
	});
});

describe("locateEdits", () => {
	it("keeps exact unique edits unchanged", () => {
		const result = locateEdits("alpha\nbeta\ngamma\n", [{ oldText: "beta", newText: "BETA" }]);
		assert.deepEqual(result, {
			kind: "ready",
			edits: [{ oldText: "beta", newText: "BETA", tier: "exact" }],
		});
	});

	it("reports exact duplicates as ambiguous with occurrence lines", () => {
		const result = locateEdits("x\nsame\ny\nsame\nz\n", [{ oldText: "same", newText: "other" }]);
		assert.deepEqual(result, { kind: "ambiguous", editIndex: 0, tier: "exact", occurrenceLines: [2, 4] });
	});

	it("classifies unicode/trailing differences as builtin-fuzzy (oldText kept for re-delegation)", () => {
		const content = "s := ‘hi’   \nnext\n";
		const result = locateEdits(content, [{ oldText: "s := 'hi'\nnext", newText: "s := 'bye'\nnext" }]);
		assert.equal(result.kind, "ready");
		if (result.kind === "ready") {
			assert.equal(result.edits[0].tier, "fuzzy");
			assert.equal(result.edits[0].oldText, "s := 'hi'\nnext");
		}
	});

	it("locates tab-indented blocks quoted with spaces and re-indents newText by consistent mapping", () => {
		const content = "\tif x {\n\t\treturn 1\n\t}\n";
		const result = locateEdits(content, [
			{ oldText: "if x {\n  return 1\n}", newText: "if y {\n  return 2\n}" },
		]);
		assert.equal(result.kind, "ready");
		if (result.kind === "ready") {
			assert.equal(result.edits[0].tier, "indent");
			assert.equal(result.edits[0].oldText, "\tif x {\n\t\treturn 1\n\t}");
			assert.equal(result.edits[0].newText, "\tif y {\n\t\treturn 2\n\t}");
		}
	});

	it("locates blocks whose indentation was dropped entirely", () => {
		const content = "\t\tfoo\n\t\tbar\n";
		const result = locateEdits(content, [{ oldText: "foo\nbar", newText: "baz\nqux" }]);
		assert.equal(result.kind, "ready");
		if (result.kind === "ready") {
			assert.equal(result.edits[0].tier, "indent");
			assert.equal(result.edits[0].newText, "\t\tbaz\n\t\tqux");
		}
	});

	it("rejects indent matches with inconsistent mapping", () => {
		// Same expected indent "  " would have to map to both "\t" and "\t\t".
		const content = "\ta\n\t\tb\n";
		const result = locateEdits(content, [{ oldText: "  a\n  b", newText: "  c\n  d" }]);
		assert.equal(result.kind, "not-found");
	});

	it("reports indent duplicates as ambiguous", () => {
		const content = "\tfoo\n\tbar\nx\n\tfoo\n\tbar\n";
		const result = locateEdits(content, [{ oldText: "foo\nbar", newText: "baz\nqux" }]);
		assert.deepEqual(result, { kind: "ambiguous", editIndex: 0, tier: "indent", occurrenceLines: [1, 4] });
	});

	it("locates blocks differing only in internal whitespace, expanding to full lines", () => {
		const content = "x  =  1\ny=2\nz = 3\n";
		const result = locateEdits(content, [{ oldText: "x = 1\ny = 2", newText: "x = 10\ny = 20" }]);
		assert.equal(result.kind, "ready");
		if (result.kind === "ready") {
			assert.equal(result.edits[0].tier, "whitespace");
			assert.equal(result.edits[0].oldText, "x  =  1\ny=2");
			assert.equal(result.edits[0].newText, "x = 10\ny = 20");
		}
	});

	it("resolves mixed exact/indent multi-edits and reports the first unresolved edit", () => {
		const content = "alpha\n\t\tbeta\n";
		const ready = locateEdits(content, [
			{ oldText: "alpha", newText: "ALPHA" },
			{ oldText: " beta", newText: " BETA" },
		]);
		assert.equal(ready.kind, "ready");
		if (ready.kind === "ready") {
			assert.deepEqual(ready.edits.map((e) => e.tier), ["exact", "indent"]);
			assert.equal(ready.edits[1].newText, "\t\tBETA");
		}

		const failed = locateEdits(content, [
			{ oldText: "alpha", newText: "ALPHA" },
			{ oldText: "missing", newText: "x" },
		]);
		assert.deepEqual(failed, { kind: "not-found", editIndex: 1 });
	});
});

describe("occurrenceLines", () => {
	it("returns 1-based line numbers of exact occurrences", () => {
		assert.deepEqual(occurrenceLines("a\nb\na\nb\na\n", "a"), [1, 3, 5]);
		assert.deepEqual(occurrenceLines("a\nb\n", "zzz"), []);
	});
});

describe("buildMissHint", () => {
	it("detects edits that appear already applied", () => {
		const content = "line one\nconst x = computeValue(a, b);\nline three\n";
		const hint = buildMissHint(content, "const x = computeValue(a, c);", "const x = computeValue(a, b);");
		assert.match(hint ?? "", /already applied|already in the file/i);
	});

	it("shows the closest actual lines, numbered and bounded", () => {
		const content = [
			"package foo",
			"",
			"func handler() {",
			"\tstart := time.Now()",
			"\trun(ctx, start)",
			"\tfinish(start)",
			"}",
			"",
		].join("\n");
		const hint = buildMissHint(
			content,
			"func handler() {\nstart := time.Now()\nrun(ctx, start)\nmissingLine()\n}",
			"func handler() {\nstart := time.Now()\nrun(ctx, start)\nextra()\n}",
		);
		assert.ok(hint, "expected a hint");
		assert.match(hint, /closest/i);
		assert.match(hint, /3: func handler\(\) \{/);
		assert.match(hint, /5: \trun\(ctx, start\)/);
	});

	it("returns undefined when little of the searched text is present", () => {
		const hint = buildMissHint("alpha\nbeta\n", "totally\ndifferent\nlines\nhere", "replacement text here");
		assert.equal(hint, undefined);
	});
});
