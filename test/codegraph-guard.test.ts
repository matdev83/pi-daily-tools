import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCodegraphLifecycleGuard } from "../extensions/codegraph-guard.ts";

describe("codegraph lifecycle guard", () => {
	it("passes the first status/sync per cwd through unchanged", () => {
		const guard = createCodegraphLifecycleGuard();
		assert.deepEqual(guard.processCommand("codegraph status", "/repo"), {
			command: "codegraph status",
			skipped: [],
		});
		assert.deepEqual(guard.processCommand("codegraph sync", "/repo"), {
			command: "codegraph sync",
			skipped: [],
		});
	});

	it("replaces repeated status/sync in the same cwd with a skip echo, keeping separators", () => {
		const guard = createCodegraphLifecycleGuard();
		guard.processCommand("codegraph status", "/repo");
		const second = guard.processCommand("codegraph status && echo done", "/repo");
		assert.deepEqual(second.skipped, ["status"]);
		assert.match(second.command, /already checked this session/);
		assert.ok(second.command.endsWith("&& echo done"), second.command);
	});

	it("tracks cwd and subcommand independently", () => {
		const guard = createCodegraphLifecycleGuard();
		guard.processCommand("codegraph status", "/repo-a");
		assert.deepEqual(guard.processCommand("codegraph status", "/repo-b").skipped, []);
		assert.deepEqual(guard.processCommand("codegraph sync", "/repo-a").skipped, []);
	});

	it("handles chained, env-prefixed, and subshell invocations", () => {
		const guard = createCodegraphLifecycleGuard();
		guard.processCommand("codegraph status", "/repo");
		const chained = guard.processCommand("cd /repo && codegraph status; codegraph explore Foo -> Bar", "/repo");
		assert.deepEqual(chained.skipped, ["status"]);
		assert.ok(chained.command.includes("codegraph explore Foo -> Bar"), chained.command);

		const env = guard.processCommand("CI=1 codegraph sync", "/repo");
		assert.deepEqual(env.skipped, []); // first sync for this cwd
		const envAgain = guard.processCommand("CI=1 codegraph sync", "/repo");
		assert.deepEqual(envAgain.skipped, ["sync"]);

		const subshell = guard.processCommand("(codegraph status)", "/repo");
		assert.deepEqual(subshell.skipped, ["status"]);
	});

	it("ignores quoted mentions and non-lifecycle subcommands", () => {
		const guard = createCodegraphLifecycleGuard();
		guard.processCommand("codegraph status", "/repo");
		const quoted = 'echo "codegraph status"';
		assert.deepEqual(guard.processCommand(quoted, "/repo"), { command: quoted, skipped: [] });
		const explore = "codegraph explore Foo";
		assert.deepEqual(guard.processCommand(explore, "/repo"), { command: explore, skipped: [] });
	});

	it("detects explore-family commands in command position only", () => {
		const guard = createCodegraphLifecycleGuard();
		assert.equal(guard.isExploreCommand("codegraph explore Foo"), true);
		assert.equal(guard.isExploreCommand("cd /repo && codegraph node Foo -f bar.go"), true);
		assert.equal(guard.isExploreCommand('echo "codegraph explore Foo"'), false);
		assert.equal(guard.isExploreCommand("codegraph status"), false);
	});

	it("tips about MCP preference only once per cwd", () => {
		const guard = createCodegraphLifecycleGuard();
		assert.equal(guard.shouldTipExplore("/repo"), true);
		assert.equal(guard.shouldTipExplore("/repo"), false);
		assert.equal(guard.shouldTipExplore("/elsewhere"), true);
	});
});
