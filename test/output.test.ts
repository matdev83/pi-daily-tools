import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	collapseCarriageReturns,
	countLines,
	formatBytes,
	formatSeconds,
	shellQuotePath,
	truncateMiddle,
	truncateMiddleFromSlices,
} from "../extensions/output.ts";

describe("collapseCarriageReturns", () => {
	it("keeps only the final frame per line", () => {
		assert.equal(collapseCarriageReturns("a\rb\nc\r\nd\re\rf\nplain"), "b\nc\nf\nplain");
	});

	it("returns text without carriage returns unchanged", () => {
		const text = "one\ntwo\n";
		assert.equal(collapseCarriageReturns(text), text);
	});

	it("collapses a progress-bar style stream to one line", () => {
		const frames = Array.from({ length: 50 }, (_, i) => `${i}%`).join("\r");
		assert.equal(collapseCarriageReturns(`${frames}\ndone\n`), "49%\ndone\n");
	});
});

describe("countLines", () => {
	it("counts lines with and without a trailing newline", () => {
		assert.equal(countLines(""), 0);
		assert.equal(countLines("a"), 1);
		assert.equal(countLines("a\n"), 1);
		assert.equal(countLines("a\nb"), 2);
		assert.equal(countLines("a\nb\n"), 2);
		assert.equal(countLines("\n\n"), 2);
	});
});

describe("formatSeconds / formatBytes", () => {
	it("formats durations", () => {
		assert.equal(formatSeconds(1.25), "1.3s");
		assert.equal(formatSeconds(45), "45.0s");
		assert.equal(formatSeconds(90), "1m30s");
		assert.equal(formatSeconds(3661), "1h01m01s");
		assert.equal(formatSeconds(119.6), "2m00s");
		assert.equal(formatSeconds(3599.6), "1h00m00s");
		assert.equal(formatSeconds(3659.6), "1h01m00s");
	});

	it("formats byte sizes", () => {
		assert.equal(formatBytes(512), "512 B");
		assert.equal(formatBytes(1536), "1.5 KiB");
		assert.equal(formatBytes(3 * 1024 * 1024), "3.0 MiB");
	});
});

describe("truncateMiddle", () => {
	const lines = Array.from({ length: 100 }, (_, i) => `line-${String(i + 1).padStart(3, "0")} content`);
	const text = `${lines.join("\n")}\n`;

	it("leaves short text untouched", () => {
		const shaped = truncateMiddle("short\ntext\n", 12000, "/tmp/full.log");
		assert.equal(shaped.truncated, false);
		assert.equal(shaped.text, "short\ntext\n");
		assert.equal(shaped.totalLines, 2);
	});

	it("keeps head and tail, omits the middle on line boundaries, and fits the limit", () => {
		const shaped = truncateMiddle(text, 600, "/tmp/full.log");
		assert.equal(shaped.truncated, true);
		assert.ok(shaped.text.length <= 600, `length ${shaped.text.length} exceeds 600`);
		assert.ok(shaped.text.startsWith("line-001"), shaped.text.slice(0, 80));
		assert.ok(shaped.text.endsWith("line-100 content\n"), shaped.text.slice(-80));
		assert.ok(!shaped.text.includes("line-050"), "middle line should be omitted");
		assert.match(shaped.text, /chars omitted \(lines \d+-\d+ of 100\)/);
		assert.match(shaped.text, /grep -n PATTERN \/tmp\/full\.log/);
		assert.match(shaped.text, /sed -n '\d+,\d+p' \/tmp\/full\.log/);
		assert.equal(shaped.totalLines, 100);
	});

	it("omits the file hint when no full path is available", () => {
		const shaped = truncateMiddle(text, 600);
		assert.equal(shaped.truncated, true);
		assert.ok(!shaped.text.includes("/tmp/full.log"));
		assert.match(shaped.text, /chars omitted/);
	});
});

describe("shellQuotePath", () => {
	it("leaves plain paths unquoted", () => {
		assert.equal(shellQuotePath("/tmp/full.log"), "/tmp/full.log");
	});

	it("single-quotes paths with spaces or shell metacharacters", () => {
		assert.equal(shellQuotePath("/tmp/my logs/full.log"), "'/tmp/my logs/full.log'");
		assert.equal(shellQuotePath("/tmp/it's.log"), "'/tmp/it'\\''s.log'");
	});

	it("quotes hint paths with spaces in truncateMiddle markers", () => {
		const lines = Array.from({ length: 100 }, (_, i) => `line-${i} content`);
		const shaped = truncateMiddle(`${lines.join("\n")}\n`, 600, "/tmp/my logs/full.log");
		assert.match(shaped.text, /grep -n PATTERN '\/tmp\/my logs\/full\.log'/);
		assert.match(shaped.text, /sed -n '\d+,\d+p' '\/tmp\/my logs\/full\.log'/);
	});
});

describe("truncateMiddleFromSlices", () => {
	it("combines head and tail slices with a byte-based marker", () => {
		const head = Array.from({ length: 200 }, (_, i) => `head-${i}`).join("\n") + "\n";
		const tail = Array.from({ length: 200 }, (_, i) => `tail-${i}`).join("\n") + "\n";
		const shaped = truncateMiddleFromSlices(head, tail, {
			limit: 900,
			totalBytes: 5 * 1024 * 1024,
			totalLines: 500000,
			fullPath: "/tmp/huge.log",
		});
		assert.equal(shaped.truncated, true);
		assert.ok(shaped.text.startsWith("head-0"));
		assert.ok(shaped.text.endsWith("tail-199\n"));
		assert.match(shaped.text, /large output \(5\.0 MiB, 500000 lines\) truncated/);
		assert.match(shaped.text, /grep -n PATTERN \/tmp\/huge\.log/);
	});
});
