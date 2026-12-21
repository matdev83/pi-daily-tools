export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			if (!line.includes("\r")) return line;
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) {
				if (parts[i] !== "") return parts[i];
			}
			return "";
		})
		.join("\n");
}

export function countLines(text: string): number {
	if (text === "") return 0;
	let lines = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\n") lines++;
	}
	return text.endsWith("\n") ? lines : lines + 1;
}

export function formatSeconds(totalSeconds: number): string {
	const s = Math.max(0, totalSeconds);
	if (s < 60) return `${s.toFixed(1)}s`;
	const whole = Math.round(s);
	const mins = Math.floor(whole / 60);
	const secs = whole % 60;
	if (mins < 60) return `${mins}m${String(secs).padStart(2, "0")}s`;
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	return `${hours}h${String(remMins).padStart(2, "0")}m${String(secs).padStart(2, "0")}s`;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

export function shellQuotePath(path: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(path)) return path;
	return `'${path.replace(/'/g, "'\\''")}'`;
}

export interface ShapedOutput {
	text: string;
	truncated: boolean;
	totalLines: number;
	outputLines: number;
	totalBytes: number;
	outputBytes: number;
}

function byteLength(text: string): number {
	return new TextEncoder().encode(text).length;
}

function headCutEnd(text: string, budget: number): number {
	if (budget >= text.length) return text.length;
	const newline = text.lastIndexOf("\n", budget);
	if (newline < budget / 2) {
		let end = budget;
		if (end > 0 && end < text.length) {
			const code = text.charCodeAt(end - 1);
			if (code >= 0xd800 && code <= 0xdbff) end -= 1;
		}
		return end;
	}
	return newline + 1;
}

function tailCutStart(text: string, budget: number): number {
	const start = text.length - budget;
	if (start <= 0) return 0;
	const newline = text.indexOf("\n", start);
	if (newline === -1 || newline - start > budget / 2) {
		let s = start;
		if (s < text.length) {
			const code = text.charCodeAt(s);
			if (code >= 0xdc00 && code <= 0xdfff) s += 1;
		}
		return s;
	}
	return newline + 1;
}

function assemble(head: string, marker: string, tail: string): string {
	const headPart = head.replace(/\n+$/, "");
	const parts: string[] = [];
	if (headPart !== "") parts.push(`${headPart}\n${marker}`);
	else parts.push(marker);
	if (tail !== "") parts.push(tail);
	return parts.join("\n");
}

export function truncateMiddle(text: string, limit: number, fullPath?: string): ShapedOutput {
	const totalLines = countLines(text);
	const totalBytes = byteLength(text);
	if (text.length <= limit) {
		return { text, truncated: false, totalLines, outputLines: totalLines, totalBytes, outputBytes: totalBytes };
	}

	const reserve = 120 + (fullPath ? fullPath.length * 3 + 64 : 0);
	let usable = limit - reserve;
	if (usable < Math.floor(limit / 2)) usable = Math.floor(limit / 2);
	if (usable < 1) usable = limit;

	let result = "";
	let outputLines = totalLines;
	for (let attempt = 0; attempt < 3; attempt++) {
		const headBudget = Math.floor(usable / 3);
		const tailBudget = usable - headBudget;
		const headEnd = headCutEnd(text, headBudget);
		let tailStart = tailCutStart(text, tailBudget);
		if (tailStart < headEnd) tailStart = headEnd;

		const head = text.slice(0, headEnd);
		const tail = text.slice(tailStart);
		const firstOmitted = head === "" ? 1 : countLines(head) + (head.endsWith("\n") ? 1 : 0);
		const tailAtBoundary = tailStart > 0 && text[tailStart - 1] === "\n";
		const lastOmitted = tailAtBoundary
			? totalLines - countLines(tail)
			: totalLines - countLines(tail) + 1;
		const omittedChars = tailStart - headEnd;

		const quoted = fullPath ? shellQuotePath(fullPath) : "";
		const where = fullPath
			? ` Full output: ${fullPath}. Search it with: grep -n PATTERN ${quoted}; read the omitted range with: sed -n '${firstOmitted},${lastOmitted}p' ${quoted}.`
			: "";
		const marker = `[${omittedChars} chars omitted (lines ${firstOmitted}-${lastOmitted} of ${totalLines}).${where}]`;
		result = assemble(head, marker, tail);
		outputLines = countLines(result);

		if (result.length <= limit) break;
		usable -= result.length - limit;
		if (usable < 1) usable = Math.max(1, Math.floor(limit / 4));
	}

	return {
		text: result,
		truncated: true,
		totalLines,
		outputLines,
		totalBytes,
		outputBytes: byteLength(result),
	};
}

export function truncateMiddleFromSlices(
	headText: string,
	tailText: string,
	options: { limit: number; totalBytes: number; totalLines: number; fullPath: string },
): ShapedOutput {
	const { limit, totalBytes, totalLines, fullPath } = options;
	const reserve = 120 + fullPath.length * 2 + 64;
	let usable = limit - reserve;
	if (usable < Math.floor(limit / 2)) usable = Math.floor(limit / 2);
	if (usable < 1) usable = limit;

	const headBudget = Math.floor(usable / 3);
	const tailBudget = usable - headBudget;
	const head = headText.slice(0, headCutEnd(headText, headBudget));
	const tail = tailText.slice(tailCutStart(tailText, tailBudget));

	const linesPart = totalLines > 0 ? `, ${totalLines} lines` : "";
	const marker =
		`[large output (${formatBytes(totalBytes)}${linesPart}) truncated. ` +
		`Full output: ${fullPath}. Search it with: grep -n PATTERN ${shellQuotePath(fullPath)}.]`;
	const text = assemble(head, marker, tail);

	return {
		text,
		truncated: true,
		totalLines,
		outputLines: countLines(text),
		totalBytes,
		outputBytes: byteLength(text),
	};
}
