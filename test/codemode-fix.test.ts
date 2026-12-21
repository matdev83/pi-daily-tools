import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fixCodemodeScript } from "../extensions/codemode-fix.ts";

describe("fixCodemodeScript", () => {
	it("escapes ${PIPESTATUS[0]} in a tools.bash template literal but leaves declared variables alone", () => {
		const code =
			'const wt = "/tmp/wt";\n' +
			"const r = await tools.bash({command: `cd ${wt} && git commit 2>&1 | tail -n 5; echo \"exit:${PIPESTATUS[0]}\"`});";
		const fixed = fixCodemodeScript(code);
		assert.ok(fixed.includes("cd ${wt}"), fixed);
		assert.ok(fixed.includes("echo \"exit:\\${PIPESTATUS[0]}\""), fixed);
	});

	it("leaves loop variables, parameters, and destructured names untouched", () => {
		const code =
			"function run(cmd, opts) { return tools.bash({command: `${cmd} ${opts.flag} ${PIPESTATUS}`}); }\n" +
			'const { target } = load("x");\n' +
			"for (let i = 0; i < 3; i++) { await tools.bash({command: `echo ${i} ${target} ${HOME}`}); }";
		const fixed = fixCodemodeScript(code);
		assert.ok(fixed.includes("${cmd} ${opts.flag}"), fixed);
		assert.ok(fixed.includes("${i} ${target}"), fixed);
		assert.ok(fixed.includes("\\${HOME}"), fixed);
	});

	it("leaves sandbox and JS globals untouched", () => {
		const code = 'await tools.bash({command: `echo ${JSON.stringify({a:1})} ${Math.max(1,2)} ${console.log}`});';
		assert.equal(fixCodemodeScript(code), code);
	});

	it("does not touch templates outside tools.bash/tools.powershell calls", () => {
		const code =
			"const s = `${PIPESTATUS}`;\n" +
			"await tools.read({path: `${UNDECLARED}`});\n" +
			"return s;";
		assert.equal(fixCodemodeScript(code), code);
	});

	it("does not touch plain quoted strings or already-escaped interpolations", () => {
		const plain = "await tools.bash({command: 'echo ${PIPESTATUS[0]}'});";
		assert.equal(fixCodemodeScript(plain), plain);
		const escaped = 'await tools.bash({command: `echo \\${PIPESTATUS[0]}`});';
		assert.equal(fixCodemodeScript(escaped), escaped);
	});

	it("escapes undeclared roots in nested templates inside a bash call only", () => {
		const code = 'const c = true; await tools.bash({command: `echo ${c ? `inner ${PIPESTATUS}` : "x"}`});';
		const fixed = fixCodemodeScript(code);
		assert.ok(fixed.includes("${c ? `inner \\${PIPESTATUS}`"), fixed);
	});

	it("rewrites process.env and process.cwd() to bash expansions", () => {
		const code =
			"await tools.bash({command: `echo ${process.env.HOME} ${process.env[\"PATH\"]} ${process.cwd()}`});";
		const fixed = fixCodemodeScript(code);
		assert.ok(fixed.includes("\\${HOME} \\${PATH} \\${PWD}"), fixed);
	});

	it("applies to tools.powershell and tracks call ranges past strings containing parens", () => {
		const code =
			'await tools.bash({command: "echo ) (", timeout: 1});\n' +
			"const s = `${PIPESTATUS}`;\n" +
			"await tools.powershell({command: `echo ${PIPESTATUS}`});";
		const fixed = fixCodemodeScript(code);
		assert.ok(fixed.includes("const s = `${PIPESTATUS}`"), fixed);
		assert.ok(fixed.includes("await tools.powershell({command: `echo \\${PIPESTATUS}`})"), fixed);
	});

	it("leaves member roots of declared objects untouched", () => {
		const code =
			'const r = await tools.bash({command: "true"});\n' +
			"await tools.bash({command: `echo ${r.output} ${UNDEF}`});";
		const fixed = fixCodemodeScript(code);
		assert.ok(fixed.includes("${r.output}"), fixed);
		assert.ok(fixed.includes("\\${UNDEF}"), fixed);
	});

	it("returns scripts without interpolations unchanged", () => {
		const code = 'await tools.bash({command: "echo hi"}); return 1;';
		assert.equal(fixCodemodeScript(code), code);
	});
});
