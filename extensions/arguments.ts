export function aliasArgs(args: unknown, aliases: Record<string, string>): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) return {};
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(aliases)) {
		if (from in out) {
			if (!(to in out)) out[to] = out[from];
			delete out[from];
		}
	}
	return out;
}

export function requireArgs(
	tool: string,
	args: unknown,
	params: Record<string, string>,
	required: readonly string[],
): void {
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");

	if (!args || typeof args !== "object" || Array.isArray(args)) {
		throw new Error(`${tool}: expected an object argument. ${tool} takes: ${expected}.`);
	}

	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return;

	const unknown = Object.keys(given).filter((key) => !(key in params));
	const unknownNote =
		unknown.length > 0 ? ` Unknown argument${unknown.length === 1 ? "" : "s"} ${unknown.map((key) => `"${key}"`).join(", ")}.` : "";
	throw new Error(
		`${tool}: missing required argument${missing.length === 1 ? "" : "s"} ${missing.map((name) => `"${name}"`).join(", ")}.${unknownNote} ${tool} takes: ${expected}.`,
	);
}
