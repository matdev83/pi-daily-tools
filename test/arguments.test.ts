import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aliasArgs, requireArgs } from "../extensions/arguments.ts";

describe("aliasArgs", () => {
	it("folds aliases onto canonical names and drops the alias keys", () => {
		assert.deepEqual(aliasArgs({ cmd: "ls", timeoutSeconds: 5 }, { cmd: "command", timeoutSeconds: "timeout" }), {
			command: "ls",
			timeout: 5,
		});
	});

	it("canonical values win over aliases", () => {
		assert.deepEqual(aliasArgs({ command: "real", cmd: "alias" }, { cmd: "command" }), { command: "real" });
	});

	it("returns an empty object for non-object input", () => {
		assert.deepEqual(aliasArgs(null, { cmd: "command" }), {});
		assert.deepEqual(aliasArgs("nope", { cmd: "command" }), {});
		assert.deepEqual(aliasArgs([1, 2], { cmd: "command" }), {});
	});
});

describe("requireArgs", () => {
	it("passes when required arguments are present, including empty strings", () => {
		assert.doesNotThrow(() =>
			requireArgs("write", { path: "a.txt", content: "" }, { path: "string", content: "string" }, [
				"path",
				"content",
			]),
		);
	});

	it("throws a loud error listing missing arguments, unknown arguments, and the full signature", () => {
		assert.throws(
			() => requireArgs("bash", { bogus: 1 }, { command: "string", timeout: "seconds" }, ["command"]),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.match(error.message, /bash: missing required argument "command"/);
				assert.match(error.message, /Unknown argument "bogus"/);
				assert.match(error.message, /bash takes: command \(string, required\), timeout \(seconds, optional\)/);
				return true;
			},
		);
	});

	it("throws for non-object arguments", () => {
		assert.throws(() => requireArgs("read", null, { path: "string" }, ["path"]), /read: expected an object argument/);
	});
});
