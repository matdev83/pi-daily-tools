export type MatchTier = "exact" | "fuzzy" | "indent" | "whitespace";

export interface LocatedEdit {
	oldText: string;
	newText: string;
	tier: MatchTier;
}

export type LocateEditsResult =
	| { kind: "ready"; edits: LocatedEdit[] }
	| { kind: "ambiguous"; editIndex: number; tier: MatchTier; occurrenceLines: number[] }
	| { kind: "not-found"; editIndex: number };

export function normalizeToLf(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function stripBomText(text: string): string {
	return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/** Length-preserving typographic normalization: quotes/dashes/spaces to ASCII. */
export function normalizeForMatch(text: string): string {
	return text
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

interface Occurrence {
	start: number;
	end: number;
}

function findOccurrences(content: string, search: string): Occurrence[] {
	const result: Occurrence[] = [];
	if (search === "") return result;
	let offset = 0;
	while ((offset = content.indexOf(search, offset)) !== -1) {
		result.push({ start: offset, end: offset + search.length });
		offset += 1;
	}
	return result;
}

interface LineInfo {
	start: number;
	contentEnd: number;
	end: number;
	text: string;
}

function splitLines(content: string): LineInfo[] {
	const lines: LineInfo[] = [];
	for (const match of content.matchAll(/[^\n]*(?:\n|$)/g)) {
		if (match[0] === "") continue;
		const start = match.index;
		const hasNewline = match[0].endsWith("\n");
		lines.push({
			start,
			contentEnd: start + match[0].length - (hasNewline ? 1 : 0),
			end: start + match[0].length,
			text: hasNewline ? match[0].slice(0, -1) : match[0],
		});
	}
	return lines;
}

function lineNumberAt(lines: LineInfo[], offset: number): number {
	let lo = 0;
	let hi = lines.length - 1;
	let answer = 0;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		if (lines[mid].start <= offset) {
			answer = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return answer + 1;
}

export function occurrenceLines(contentLf: string, searchLf: string): number[] {
	if (searchLf === "") return [];
	const lines = splitLines(contentLf);
	return findOccurrences(contentLf, searchLf).map((occ) => lineNumberAt(lines, occ.start));
}

type SingleLocate =
	| { kind: "found"; tier: MatchTier; oldText: string; newText: string }
	| { kind: "ambiguous"; tier: MatchTier; occurrenceLines: number[] }
	| { kind: "not-found" };

type IndentResult =
	| { kind: "found"; tier: "indent"; oldText: string; newText: string }
	| { kind: "ambiguous"; tier: "indent"; occurrenceLines: number[] }
	| { kind: "not-found"; strippedCandidateSeen: boolean };

function leadingWhitespace(line: string): string {
	return line.slice(0, line.length - line.trimStart().length);
}

function applyIndentMapping(newText: string, mapping: Map<string, string>): string {
	if (mapping.size === 0) return newText;
	const entries = [...mapping.entries()].sort((a, b) => b[0].length - a[0].length);
	return newText
		.split("\n")
		.map((line) => {
			if (line.trimStart() === "") return line;
			const leading = leadingWhitespace(line);
			for (const [expected, actual] of entries) {
				if (leading.startsWith(expected)) {
					return actual + leading.slice(expected.length) + line.slice(leading.length);
				}
			}
			return line;
		})
		.join("\n");
}

function locateIndent(contentLf: string, oldTextLf: string, newTextLf: string): IndentResult {
	const trailingNewline = oldTextLf.endsWith("\n");
	const expected = oldTextLf.split("\n");
	if (trailingNewline) expected.pop();
	if (expected.length === 0) return { kind: "not-found", strippedCandidateSeen: false };

	const lines = splitLines(contentLf);
	const keyOf = (line: string) => normalizeForMatch(line).trimEnd().trimStart();
	const expectedKeys = expected.map(keyOf);
	const expectedLeads = expected.map(leadingWhitespace);

	const candidates: Array<{ startLine: number; mapping: Map<string, string> }> = [];
	let strippedCandidateSeen = false;
	for (let start = 0; start + expected.length <= lines.length; start++) {
		const mapping = new Map<string, string>();
		let ok = true;
		let strippedEqual = true;
		for (let j = 0; j < expected.length; j++) {
			const actual = lines[start + j];
			if (keyOf(actual.text) !== expectedKeys[j]) {
				ok = false;
				strippedEqual = false;
				break;
			}
			if (expectedKeys[j] !== "") {
				const actualLead = leadingWhitespace(actual.text);
				const existing = mapping.get(expectedLeads[j]);
				if (existing !== undefined && existing !== actualLead) {
					ok = false;
					break;
				}
				mapping.set(expectedLeads[j], actualLead);
			}
		}
		if (strippedEqual) strippedCandidateSeen = true;
		if (ok) candidates.push({ startLine: start, mapping });
	}

	if (candidates.length === 0) return { kind: "not-found", strippedCandidateSeen };
	if (candidates.length > 1) {
		return {
			kind: "ambiguous",
			tier: "indent",
			occurrenceLines: candidates.map((c) => c.startLine + 1),
		};
	}

	const [{ startLine, mapping }] = candidates;
	const lastLine = lines[startLine + expected.length - 1];
	const sliceEnd = trailingNewline && lastLine.end > lastLine.contentEnd ? lastLine.end : lastLine.contentEnd;
	return {
		kind: "found",
		tier: "indent",
		oldText: contentLf.slice(lines[startLine].start, sliceEnd),
		newText: applyIndentMapping(newTextLf, mapping),
	};
}

function locateWhitespace(contentLf: string, oldTextLf: string, newTextLf: string): SingleLocate {
	const strippedOld = oldTextLf.replace(/\s+/g, "");
	if (strippedOld === "") return { kind: "not-found" };

	const strippedChars: string[] = [];
	const positionMap: number[] = [];
	for (let i = 0; i < contentLf.length; i++) {
		if (!/\s/.test(contentLf[i])) {
			strippedChars.push(contentLf[i]);
			positionMap.push(i);
		}
	}
	const strippedContent = strippedChars.join("");
	const occurrences = findOccurrences(strippedContent, strippedOld);
	if (occurrences.length === 0) return { kind: "not-found" };

	const lines = splitLines(contentLf);
	const lineOf = (offset: number) => lineNumberAt(lines, offset) - 1;
	const expanded = occurrences.map((occ) => {
		const firstPos = positionMap[occ.start];
		const lastPos = positionMap[occ.end - 1];
		const firstLine = lines[lineOf(firstPos)];
		const lastLine = lines[lineOf(lastPos)];
		const sliceEnd =
			oldTextLf.endsWith("\n") && lastLine.end > lastLine.contentEnd ? lastLine.end : lastLine.contentEnd;
		return { start: firstLine.start, end: sliceEnd, line: lineOf(firstPos) + 1 };
	});
	if (expanded.length > 1) {
		return {
			kind: "ambiguous",
			tier: "whitespace",
			occurrenceLines: expanded.map((e) => e.line),
		};
	}

	const [only] = expanded;
	return {
		kind: "found",
		tier: "whitespace",
		oldText: contentLf.slice(only.start, only.end),
		newText: newTextLf,
	};
}

function locateSingle(
	contentLf: string,
	oldTextLf: string,
	newTextLf: string,
): SingleLocate {
	const exact = findOccurrences(contentLf, oldTextLf);
	if (exact.length === 1) {
		return { kind: "found", tier: "exact", oldText: oldTextLf, newText: newTextLf };
	}
	if (exact.length > 1) {
		const lines = splitLines(contentLf);
		return {
			kind: "ambiguous",
			tier: "exact",
			occurrenceLines: exact.map((occ) => lineNumberAt(lines, occ.start)),
		};
	}

	// Pi's built-in edit already resolves unicode/trailing-whitespace
	// differences; classify those here so multi-edit calls keep the
	// original oldText and let the built-in retry handle them.
	const fuzzyKey = (text: string) =>
		text
			.split("\n")
			.map((line) => normalizeForMatch(line).trimEnd())
			.join("\n");
	const fuzzyOccurrences = findOccurrences(fuzzyKey(contentLf), fuzzyKey(oldTextLf));
	if (fuzzyOccurrences.length === 1) {
		return { kind: "found", tier: "fuzzy", oldText: oldTextLf, newText: newTextLf };
	}
	if (fuzzyOccurrences.length > 1) {
		const lines = splitLines(contentLf);
		return {
			kind: "ambiguous",
			tier: "fuzzy",
			occurrenceLines: fuzzyOccurrences.map((occ) => lineNumberAt(lines, occ.start)),
		};
	}

	const indent = locateIndent(contentLf, oldTextLf, newTextLf);
	if (indent.kind !== "not-found") return indent;
	// A stripped-equal block whose indentation mapping is inconsistent must
	// not fall through to whitespace-blind matching: its line structure
	// differs in depth, and replacing it wholesale could flatten nesting.
	if (indent.strippedCandidateSeen) return { kind: "not-found" };

	return locateWhitespace(contentLf, oldTextLf, newTextLf);
}

export function locateEdits(
	contentLf: string,
	edits: Array<{ oldText: string; newText: string }>,
): LocateEditsResult {
	const located: LocatedEdit[] = [];
	for (let i = 0; i < edits.length; i++) {
		const oldTextLf = normalizeToLf(edits[i].oldText);
		const newTextLf = normalizeToLf(edits[i].newText);
		const result = locateSingle(contentLf, oldTextLf, newTextLf);
		if (result.kind === "ambiguous") {
			return { kind: "ambiguous", editIndex: i, tier: result.tier, occurrenceLines: result.occurrenceLines };
		}
		if (result.kind === "not-found") {
			return { kind: "not-found", editIndex: i };
		}
		located.push({ oldText: result.oldText, newText: result.newText, tier: result.tier });
	}
	return { kind: "ready", edits: located };
}

export function buildMissHint(
	contentLf: string,
	oldTextLf: string,
	newTextLf: string,
): string | undefined {
	if (
		newTextLf.trim().length >= 20 &&
		normalizeForMatch(contentLf).includes(normalizeForMatch(newTextLf))
	) {
		return "newString is already in the file, so this edit may already be applied.";
	}

	const hintLines = 12;
	const hintLineLength = 200;
	const key = (line: string) => normalizeForMatch(line).replace(/\s+/g, " ").trim();
	const distinct = (line: string) => /[\p{L}\p{N}]/u.test(line);
	const lines = contentLf.split("\n");
	const search = oldTextLf.split("\n");

	const positions = new Map<string, number[]>();
	lines.forEach((line, index) => {
		const value = key(line);
		if (!distinct(value)) return;
		const found = positions.get(value);
		if (found) found.push(index);
		else positions.set(value, [index]);
	});

	const votes = new Map<number, number>();
	let wanted = 0;
	search.forEach((line, offset) => {
		const value = key(line);
		if (!distinct(value)) return;
		wanted++;
		for (const index of positions.get(value) ?? []) {
			votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1);
		}
	});

	let bestStart = 0;
	let bestCount = 0;
	for (const [start, count] of votes) {
		if (count > bestCount) {
			bestStart = start;
			bestCount = count;
		}
	}
	if (bestCount === 0 || bestCount * 2 < wanted) return undefined;

	const matched = search.flatMap((line, offset) => {
		const value = key(line);
		const index = bestStart + offset;
		return value !== "" && index >= 0 && index < lines.length && key(lines[index]) === value
			? [index]
			: [];
	});
	if (matched.length === 0) return undefined;

	const from = matched[0];
	const to = Math.min(matched[matched.length - 1] + 1, from + hintLines);
	return [
		"The closest lines in the file:",
		...lines
			.slice(from, to)
			.map(
				(line, index) =>
					`${from + index + 1}: ${line.length > hintLineLength ? `${line.slice(0, hintLineLength)}…` : line}`,
			),
	].join("\n");
}
