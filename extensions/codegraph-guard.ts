export type CodegraphLifecycleSubcommand = "status" | "sync";

export interface LifecycleGuard {
	processCommand(
		command: string,
		cwd: string,
	): { command: string; skipped: CodegraphLifecycleSubcommand[] };
	isExploreCommand(command: string): boolean;
	shouldTipExplore(cwd: string): boolean;
}

interface Segment {
	text: string;
	separatorAfter: string;
}

function splitSegments(command: string): Segment[] {
	const segments: Segment[] = [];
	let quote: string | null = null;
	let start = 0;
	let i = 0;
	while (i < command.length) {
		const ch = command[i];
		if (quote !== null) {
			if (ch === "\\" && quote !== "'") i++;
			else if (ch === quote) quote = null;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			i++;
			continue;
		}
		if (ch === "\\") {
			i += 2;
			continue;
		}
		const two = command.slice(i, i + 2);
		if (two === "&&" || two === "||") {
			segments.push({ text: command.slice(start, i), separatorAfter: two });
			i += 2;
			start = i;
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "|") {
			segments.push({ text: command.slice(start, i), separatorAfter: ch });
			i++;
			start = i;
			continue;
		}
		i++;
	}
	segments.push({ text: command.slice(start), separatorAfter: "" });
	return segments;
}

const COMMAND_PREFIX = String.raw`^(?:\(+\s*)?(?:(?:command|time)\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*`;

function lifecycleSubcommand(segmentText: string): CodegraphLifecycleSubcommand | null {
	const match = segmentText.trim().match(new RegExp(`${COMMAND_PREFIX}codegraph\\s+(status|sync)\\b`));
	return match ? (match[1] as CodegraphLifecycleSubcommand) : null;
}

function isExploreSegment(segmentText: string): boolean {
	return new RegExp(
		`${COMMAND_PREFIX}codegraph\\s+(?:explore|node|query|callers|callees|impact|affected)\\b`,
	).test(segmentText.trim());
}

export function createCodegraphLifecycleGuard(): LifecycleGuard {
	const seen = new Set<string>();
	const tipped = new Set<string>();

	return {
		processCommand(command, cwd) {
			const segments = splitSegments(command);
			const skipped: CodegraphLifecycleSubcommand[] = [];
			let changed = false;

			const texts = segments.map((segment) => {
				const sub = lifecycleSubcommand(segment.text);
				if (!sub) return segment.text;
				const key = `${cwd}\0${sub}`;
				if (!seen.has(key)) {
					seen.add(key);
					return segment.text;
				}
				skipped.push(sub);
				changed = true;
				return `echo "[pi-daily-tools] 'codegraph ${sub}' already checked this session for this directory; skipping (a live watcher maintains the index)" >&2`;
			});

			if (!changed) return { command, skipped };
			let result = "";
			texts.forEach((text, index) => {
				result += text + segments[index].separatorAfter;
			});
			return { command: result, skipped };
		},

		isExploreCommand(command) {
			return splitSegments(command).some((segment) => isExploreSegment(segment.text));
		},

		shouldTipExplore(cwd) {
			if (tipped.has(cwd)) return false;
			tipped.add(cwd);
			return true;
		},
	};
}
