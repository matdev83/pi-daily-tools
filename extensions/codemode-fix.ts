const SANDBOX_GLOBALS = new Set([
	"ALL_TOOLS",
	"Array",
	"ArrayBuffer",
	"BigInt",
	"Boolean",
	"DataView",
	"Date",
	"Error",
	"Infinity",
	"Intl",
	"JSON",
	"Map",
	"Math",
	"NaN",
	"Number",
	"Object",
	"Promise",
	"Proxy",
	"ReferenceError",
	"Reflect",
	"RegExp",
	"Set",
	"String",
	"Symbol",
	"SyntaxError",
	"TypeError",
	"WeakMap",
	"WeakSet",
	"api",
	"console",
	"decodeURI",
	"decodeURIComponent",
	"describeNamespace",
	"describeTool",
	"encodeURI",
	"encodeURIComponent",
	"exit",
	"globalThis",
	"image",
	"isFinite",
	"isNaN",
	"load",
	"models",
	"parseFloat",
	"parseInt",
	"searchTools",
	"store",
	"text",
	"tools",
	"undefined",
]);

const IDENTIFIER = "[A-Za-z_$][A-Za-z0-9_$]*";

function collectDeclaredNames(code: string): Set<string> {
	const declared = new Set<string>();

	const addMatches = (pattern: RegExp) => {
		for (const match of code.matchAll(pattern)) {
			if (match[1]) declared.add(match[1]);
		}
	};

	addMatches(new RegExp(`\\b(?:const|let|var)\\s+(${IDENTIFIER})`, "g"));
	addMatches(new RegExp(`\\bfunction\\s*\\*?\\s*(${IDENTIFIER})`, "g"));
	addMatches(new RegExp(`\\bclass\\s+(${IDENTIFIER})`, "g"));
	addMatches(new RegExp(`\\bcatch\\s*\\(\\s*(${IDENTIFIER})`, "g"));

	// Parenthesised parameter lists (function declarations and arrow functions).
	for (const match of code.matchAll(/\(([^()]*)\)\s*=>/g)) {
		for (const token of match[1].matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) declared.add(token[0]);
	}
	for (const match of code.matchAll(/\bfunction\s*\*?\s*(?:[A-Za-z_$][A-Za-z0-9_$]*)?\s*\(([^()]*)\)/g)) {
		for (const token of match[1].matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) declared.add(token[0]);
	}
	// Single-parameter arrow functions: x => ...
	for (const match of code.matchAll(/(?<![\w$.])([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g)) {
		declared.add(match[1]);
	}
	// Destructuring declarations: const { a, b: c } = ... / const [d] = ...
	for (const match of code.matchAll(/\b(?:const|let|var)\s*(?:\{([^}]*)\}|\[([^\]]*)\])/g)) {
		for (const part of (match[1] ?? match[2] ?? "").split(",")) {
			const name = part.split(/[:=]/)[0].trim().replace(/^\.\.\./, "");
			if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) declared.add(name);
		}
	}

	return declared;
}

interface Interpolation {
	dollar: number;
	exprStart: number;
	exprEnd: number;
	inBashCall: boolean;
}

type Frame =
	| { kind: "template"; inBashCall: boolean }
	| { kind: "expr"; dollar: number; braceDepth: number; inBashCall: boolean };

const REGEX_PREFIX_CHARS = new Set("(,=:[!&|?;{}^~+-*%<>".split(""));
const REGEX_PREFIX_WORDS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "instanceof", "yield", "await", "new"]);

function regexAllowedBefore(code: string, index: number): boolean {
	let i = index - 1;
	while (i >= 0 && /\s/.test(code[i])) i--;
	if (i < 0) return true;
	const ch = code[i];
	if (/[A-Za-z0-9_$]/.test(ch)) {
		let j = i;
		while (j >= 0 && /[A-Za-z0-9_$]/.test(code[j])) j--;
		return REGEX_PREFIX_WORDS.has(code.slice(j + 1, i + 1));
	}
	if (ch === ")" || ch === "]") return false;
	return REGEX_PREFIX_CHARS.has(ch);
}

function collectInterpolations(code: string): Interpolation[] {
	const interpolations: Interpolation[] = [];
	const stack: Frame[] = [];
	const bashCallDepths: number[] = [];
	let parenDepth = 0;
	let i = 0;

	const top = () => stack[stack.length - 1];
	const inBashCall = () => bashCallDepths.length > 0;

	while (i < code.length) {
		const frame = top();

		if (frame?.kind === "template") {
			const ch = code[i];
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === "`") {
				stack.pop();
				i++;
				continue;
			}
			if (ch === "$" && code[i + 1] === "{") {
				stack.push({ kind: "expr", dollar: i, braceDepth: 0, inBashCall: frame.inBashCall });
				i += 2;
				continue;
			}
			i++;
			continue;
		}

		// Code context (top level, or inside a template interpolation).
		const ch = code[i];

		if (ch === "/" && code[i + 1] === "/") {
			const end = code.indexOf("\n", i + 2);
			i = end === -1 ? code.length : end;
			continue;
		}
		if (ch === "/" && code[i + 1] === "*") {
			const end = code.indexOf("*/", i + 2);
			i = end === -1 ? code.length : end + 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			i++;
			while (i < code.length && code[i] !== ch) {
				if (code[i] === "\\") i++;
				i++;
			}
			i++;
			continue;
		}
		if (ch === "/" && regexAllowedBefore(code, i)) {
			i++;
			let inClass = false;
			while (i < code.length) {
				const rc = code[i];
				if (rc === "\\") {
					i += 2;
					continue;
				}
				if (rc === "[") inClass = true;
				else if (rc === "]") inClass = false;
				else if (rc === "/" && !inClass) break;
				else if (rc === "\n") break;
				i++;
			}
			i++;
			while (i < code.length && /[a-z]/.test(code[i])) i++;
			continue;
		}
		if (ch === "`") {
			stack.push({ kind: "template", inBashCall: inBashCall() });
			i++;
			continue;
		}
		if (ch === "{") {
			if (frame?.kind === "expr") frame.braceDepth++;
			i++;
			continue;
		}
		if (ch === "}") {
			if (frame?.kind === "expr") {
				if (frame.braceDepth === 0) {
					interpolations.push({
						dollar: frame.dollar,
						exprStart: frame.dollar + 2,
						exprEnd: i,
						inBashCall: frame.inBashCall,
					});
					stack.pop();
				} else {
					frame.braceDepth--;
				}
			}
			i++;
			continue;
		}

		const bashCall = code.slice(i).match(/^tools\s*\.\s*(?:bash|powershell)\s*\(/);
		if (bashCall && (i === 0 || !/[A-Za-z0-9_$.]/.test(code[i - 1]))) {
			parenDepth++;
			bashCallDepths.push(parenDepth);
			i += bashCall[0].length;
			continue;
		}
		if (ch === "(") {
			parenDepth++;
			i++;
			continue;
		}
		if (ch === ")") {
			parenDepth--;
			while (bashCallDepths.length > 0 && bashCallDepths[bashCallDepths.length - 1] > parenDepth) {
				bashCallDepths.pop();
			}
			i++;
			continue;
		}
		i++;
	}

	return interpolations;
}

const PROCESS_ENV_DOT = /^process\s*\.\s*env\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)$/;
const PROCESS_ENV_INDEX = /^process\s*\.\s*env\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]$/;
const PROCESS_CWD = /^process\s*\.\s*cwd\s*\(\s*\)$/;

export function fixCodemodeScript(code: string): string {
	if (!code.includes("${")) return code;

	const declared = collectDeclaredNames(code);
	const edits: Array<{ start: number; end: number; replacement: string }> = [];

	for (const interpolation of collectInterpolations(code)) {
		if (!interpolation.inBashCall) continue;
		const expr = code.slice(interpolation.exprStart, interpolation.exprEnd).trim();

		const envMatch = expr.match(PROCESS_ENV_DOT) ?? expr.match(PROCESS_ENV_INDEX);
		if (envMatch) {
			edits.push({
				start: interpolation.dollar,
				end: interpolation.exprEnd + 1,
				replacement: "\\${" + envMatch[1] + "}",
			});
			continue;
		}
		if (PROCESS_CWD.test(expr)) {
			edits.push({
				start: interpolation.dollar,
				end: interpolation.exprEnd + 1,
				replacement: "\\${PWD}",
			});
			continue;
		}

		const root = expr.match(/^([A-Za-z_$][A-Za-z0-9_$]*)/)?.[1];
		if (!root || declared.has(root) || SANDBOX_GLOBALS.has(root)) continue;

		edits.push({
			start: interpolation.dollar,
			end: interpolation.exprEnd + 1,
			replacement: `\\${code.slice(interpolation.dollar, interpolation.exprEnd + 1)}`,
		});
	}

	if (edits.length === 0) return code;

	let result = code;
	for (const edit of edits.sort((a, b) => b.start - a.start)) {
		result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
	}
	return result;
}
