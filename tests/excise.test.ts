import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type SessionEntryLike,
	type SessionProjectionLike,
	buildContextMap,
	renderContextMap,
} from "../src/context-map.ts";
import { parseExcisionPlan, resolveExcisionPlan } from "../src/excise.ts";
import { buildNevermindPrompt, buildRetryPrompt } from "../src/prompt.ts";

function makeUser(id: string, text: string): SessionEntryLike {
	return {
		type: "message",
		id,
		message: { role: "user", content: text },
	};
}

function makeAssistant(
	id: string,
	content: Array<Record<string, unknown>>,
): SessionEntryLike {
	return {
		type: "message",
		id,
		message: { role: "assistant", content },
	};
}

function makeToolResult(id: string, toolCallId: string, toolName: string, text: string): SessionEntryLike {
	return {
		type: "message",
		id,
		message: {
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text }],
			isError: false,
		},
	};
}

function makeFixture(): {
	allEntries: SessionEntryLike[];
	projection: SessionProjectionLike;
} {
	const sys: SessionEntryLike = {
		type: "message",
		id: "e0",
		message: { role: "system", content: "system prompt" },
	};
	const u1 = makeUser("e1", "Please fix the flaky auth test.");
	const a1 = makeAssistant("e2", [
		{ type: "text", text: "Let me read the auth module and run pytest." },
		{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "src/auth.ts" } },
		{ type: "toolCall", id: "call_2", name: "bash", arguments: { command: "pytest tests/auth" } },
	]);
	const r1 = makeToolResult("e3", "call_1", "read", "x".repeat(4000));
	const r2 = makeToolResult("e4", "call_2", "bash", "FAILED ".repeat(2000));
	const a2 = makeAssistant("e5", [{ type: "text", text: "Found the issue in token rotation." }]);
	const u2 = makeUser("e6", "Great, now let's clean up the schema migration.");
	const a3 = makeAssistant("e7", [{ type: "text", text: "Looking at the migration next." }]);

	const allEntries = [sys, u1, a1, r1, r2, a2, u2, a3];
	const projection: SessionProjectionLike = {
		entries: allEntries.map((entry) => ({
			sourceEntry: entry,
			messages: entry.message ? [entry.message] : [],
		})),
		messages: allEntries.flatMap((entry) => (entry.message ? [entry.message] : [])),
	};
	return { allEntries, projection };
}

describe("buildContextMap & renderContextMap", () => {
	it("skips system entries, links tool calls to results, and computes funes seq ranges", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);

		assert.strictEqual(map.items.length, 7);
		assert.strictEqual(map.items[0].entryId, "e1");
		assert.strictEqual(map.items[0].role, "user");
		assert.strictEqual(map.items[0].editable, true);
		assert.strictEqual(map.items[0].funesSeqStart, 1000);
		assert.strictEqual(map.items[0].funesSeqEnd, 1999);

		// e2 is #2 assistant with two child tool results (#3 and #4).
		assert.strictEqual(map.items[1].entryId, "e2");
		assert.deepStrictEqual(map.items[1].childToolResultIndices, [3, 4]);
		assert.strictEqual(map.items[2].parentAssistantIndex, 2);
		assert.strictEqual(map.items[3].parentAssistantIndex, 2);

		const rendered = renderContextMap(map);
		assert.match(rendered, /#1\s+user/);
		assert.match(rendered, /#2\s+asst/);
		assert.match(rendered, /#3\s+↳ read/);
		assert.match(rendered, /#4\s+↳ bash/);
	});

	it("marks compaction entries as pinned and previously edited entries as edited", () => {
		const comp: SessionEntryLike = { type: "compaction", id: "c1", summary: "earlier summary" };
		const u1 = makeUser("u1", "hello");
		const edit: SessionEntryLike = { type: "context_edit", id: "ce1", targetId: "u1" };
		const allEntries = [comp, u1, edit];
		const projection: SessionProjectionLike = {
			entries: [
				{ sourceEntry: comp, messages: [{ role: "compactionSummary", summary: "earlier summary" }] },
				{ sourceEntry: u1, messages: [u1.message!] },
				{ sourceEntry: edit, messages: [] },
			],
			messages: [{ role: "compactionSummary", summary: "earlier summary" }, u1.message!],
		};

		const map = buildContextMap(projection, allEntries, allEntries);
		assert.strictEqual(map.items.length, 2);
		assert.strictEqual(map.items[0].editable, false);
		assert.strictEqual(map.items[1].editable, true);
		assert.strictEqual(map.items[1].alreadyEdited, true);

		const rendered = renderContextMap(map);
		assert.match(rendered, /\[pinned\]/);
		assert.match(rendered, /\[edited\]/);
	});

	it("links duplicate toolCallIds to the nearest preceding assistant", () => {
		const u1 = makeUser("e0", "start");
		const a1 = makeAssistant("e1", [{ type: "toolCall", id: "dup", name: "read", arguments: { path: "a.ts" } }]);
		const r1 = makeToolResult("e2", "dup", "read", "first file");
		const a2 = makeAssistant("e3", [{ type: "toolCall", id: "dup", name: "read", arguments: { path: "b.ts" } }]);
		const r2 = makeToolResult("e4", "dup", "read", "second file");
		const allEntries = [u1, a1, r1, a2, r2];
		const projection: SessionProjectionLike = {
			entries: allEntries.map((entry) => ({ sourceEntry: entry, messages: [entry.message!] })),
			messages: allEntries.map((entry) => entry.message!),
		};

		const map = buildContextMap(projection, allEntries, allEntries);
		assert.deepStrictEqual(map.items[1].childToolResultIndices, [3]);
		assert.strictEqual(map.items[2].parentAssistantIndex, 2);
		assert.deepStrictEqual(map.items[3].childToolResultIndices, [5]);
		assert.strictEqual(map.items[4].parentAssistantIndex, 4);
	});
});

describe("parseExcisionPlan", () => {
	it("parses raw JSON, fenced JSON, and hash-prefixed indices", () => {
		const raw = [
			"Here is the plan:",
			"```json",
			JSON.stringify({
				ops: [
					{ op: "drop", target: "#2", reason: "dead end" },
					{ op: "elide", target: "4", summary: "pytest failed" },
					{ op: "fold", from: 5, to: 6, summary: "completed auth work" },
				],
			}),
			"```",
		].join("\n");

		const res = parseExcisionPlan(raw);
		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		assert.deepStrictEqual(res.value.ops, [
			{ op: "drop", from: 2, to: 2, reason: "dead end" },
			{ op: "elide", target: 4, summary: "pytest failed" },
			{ op: "fold", from: 5, to: 6, summary: "completed auth work" },
		]);
	});

	it("parses unfenced JSON embedded in prose without being overwritten by nested objects", () => {
		const raw =
			'Sure, trimming the noisy reads now:\n{"ops": [{"op": "elide", "from": 4, "to": 4, "summary": "pytest failed"}, {"op": "drop", "from": 2, "to": 3, "reason": "stale"}]}\nDone!';
		const res = parseExcisionPlan(raw);
		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		assert.deepStrictEqual(res.value.ops, [
			{ op: "elide", target: 4, summary: "pytest failed" },
			{ op: "drop", from: 2, to: 3, reason: "stale" },
		]);
	});

	it("rejects malformed plans with clear errors", () => {
		assert.strictEqual(parseExcisionPlan("not json at all").ok, false);
		assert.strictEqual(parseExcisionPlan('{"ops": [{"op": "elide", "target": 3, "summary": ""}]}').ok, false);
		assert.strictEqual(parseExcisionPlan('{"ops": [{"op": "elide", "from": 2, "to": 4, "summary": "span"}]}').ok, false);
		assert.strictEqual(parseExcisionPlan('{"ops": [{"op": "drop", "from": 5, "to": 2}]}').ok, false);
		assert.strictEqual(parseExcisionPlan('{"ops": [{"op": "nuke", "target": 1}]}').ok, false);
	});
});

describe("resolveExcisionPlan", () => {
	it("elides a heavy tool result with a funes pointer while keeping parent assistant intact", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);

		const res = resolveExcisionPlan(
			{ ops: [{ op: "elide", target: 4, summary: "pytest failed in rotateToken" }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: true },
		);

		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		assert.strictEqual(res.value.drafts.length, 1);
		assert.strictEqual(res.value.drafts[0].targetId, "e4");
		assert.notStrictEqual(res.value.drafts[0].replacement, null);
		assert.match(
			res.value.drafts[0].replacement!.content,
			/pytest failed in rotateToken.*SELECT \* FROM read_session\('pi', 'sess-123', from_seq:=4000, to_seq:=4999, max_chars:=NULL\)/,
		);
		assert.strictEqual(res.value.tokensSaved > 3000, true);
	});

	it("omits funes pointer when funes is not active", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);

		const res = resolveExcisionPlan(
			{ ops: [{ op: "elide", target: 3, summary: "read auth.ts" }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: false },
		);

		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		assert.strictEqual(res.value.drafts[0].replacement!.content.includes("funes:"), false);
	});

	it("expands dropping an assistant turn to also omit its paired tool results", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);

		const res = resolveExcisionPlan(
			{ ops: [{ op: "drop", from: 2, to: 2, reason: "abandoned check" }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: true },
		);

		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		assert.deepStrictEqual(
			res.value.drafts.map((d) => [d.targetId, d.replacement]),
			[
				["e2", null],
				["e3", null],
				["e4", null],
			],
		);
	});

	it("converts dropping a lone tool result into an elide stub to preserve tool call pairing", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);

		const res = resolveExcisionPlan(
			{ ops: [{ op: "drop", from: 4, to: 4, reason: "noisy test output" }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: true },
		);

		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		assert.strictEqual(res.value.drafts.length, 1);
		assert.strictEqual(res.value.drafts[0].targetId, "e4");
		assert.notStrictEqual(res.value.drafts[0].replacement, null);
		assert.match(res.value.drafts[0].replacement!.content, /\[elided .*noisy test output/);
	});

	it("folds a completed span at conversation start onto the user entry to keep valid role order", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);

		const res = resolveExcisionPlan(
			{ ops: [{ op: "fold", from: 1, to: 5, summary: "Fixed flaky auth test in rotateToken." }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: true },
		);

		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		const byId = new Map(res.value.drafts.map((d) => [d.targetId, d.replacement]));
		assert.notStrictEqual(byId.get("e1"), null);
		assert.match(
			byId.get("e1")!.content,
			/\[folded \(5 entries, .*Fixed flaky auth test in rotateToken\..*SELECT \* FROM read_session\('pi', 'sess-123', from_seq:=1000, to_seq:=5999, max_chars:=NULL\)/,
		);
		assert.strictEqual(byId.get("e2"), null);
		assert.strictEqual(byId.get("e3"), null);
		assert.strictEqual(byId.get("e4"), null);
		assert.strictEqual(byId.get("e5"), null);
	});

	it("preserves a stub if dropping #1 user would leave an assistant entry first", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);

		const res = resolveExcisionPlan(
			{ ops: [{ op: "drop", from: 1, to: 1, reason: "old prompt" }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: false },
		);

		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		assert.strictEqual(res.value.drafts.length, 1);
		assert.strictEqual(res.value.drafts[0].targetId, "e1");
		assert.notStrictEqual(res.value.drafts[0].replacement, null);
	});

	it("omits child tool results when eliding an assistant turn with tool calls", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);

		const res = resolveExcisionPlan(
			{ ops: [{ op: "elide", target: 2, summary: "Checked auth.ts and ran pytest" }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: false },
		);

		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		const byId = new Map(res.value.drafts.map((d) => [d.targetId, d.replacement]));
		assert.notStrictEqual(byId.get("e2"), null);
		assert.strictEqual(byId.get("e3"), null);
		assert.strictEqual(byId.get("e4"), null);
	});

	it("rejects dropping the entire conversation or overlapping operations", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);

		const allDropped = resolveExcisionPlan(
			{ ops: [{ op: "drop", from: 1, to: 7 }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: false },
		);
		assert.strictEqual(allDropped.ok, false);

		const overlap = resolveExcisionPlan(
			{
				ops: [
					{ op: "drop", from: 2, to: 4 },
					{ op: "elide", target: 3, summary: "dup" },
				],
			},
			map,
			{ sessionId: "sess-123", includeFunesHints: false },
		);
		assert.strictEqual(overlap.ok, false);

		const outOfRange = resolveExcisionPlan(
			{ ops: [{ op: "drop", from: 1, to: 99 }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: false },
		);
		assert.strictEqual(outOfRange.ok, false);
	});

	it("skips zero-savings re-elides and preserves prior funes seq range on re-fold", () => {
		const priorStub =
			"[folded (4 entries, 12.0k tok): early setup | funes: SELECT * FROM read_session('pi', 'sess-123', from_seq:=1000, to_seq:=4999, max_chars:=NULL)]";
		const u1 = makeUser("e1", "original long prompt ".repeat(200));
		const ce1: SessionEntryLike = { type: "context_edit", id: "ce1", targetId: "e1" };
		const a1 = makeAssistant("e5", [{ type: "text", text: "big response ".repeat(400) }]);
		const u2 = makeUser("e6", "next task");
		const allEntries = [u1, ce1, a1, u2];
		const projection: SessionProjectionLike = {
			entries: [
				{ sourceEntry: u1, messages: [{ role: "user", content: priorStub }] },
				{ sourceEntry: ce1, messages: [] },
				{ sourceEntry: a1, messages: [a1.message!] },
				{ sourceEntry: u2, messages: [u2.message!] },
			],
			messages: [{ role: "user", content: priorStub }, a1.message!, u2.message!],
		};

		const map = buildContextMap(projection, allEntries, allEntries);

		// Re-eliding a small stub with a longer summary produces no net savings and is skipped.
		const noOp = resolveExcisionPlan(
			{ ops: [{ op: "elide", target: 1, summary: "even longer replacement summary ".repeat(10) }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: true },
		);
		assert.strictEqual(noOp.ok, true);
		if (!noOp.ok) return;
		assert.strictEqual(noOp.value.drafts.length, 0);

		// Re-folding #1..#2 preserves the embedded from_seq:=1000..4999 window along with #2.
		const refold = resolveExcisionPlan(
			{ ops: [{ op: "fold", from: 1, to: 2, summary: "setup and response done" }] },
			map,
			{ sessionId: "sess-123", includeFunesHints: true },
		);
		assert.strictEqual(refold.ok, true);
		if (!refold.ok) return;
		const byId = new Map(refold.value.drafts.map((d) => [d.targetId, d.replacement]));
		assert.match(byId.get("e1")!.content, /from_seq:=0, to_seq:=4999, max_chars:=NULL/);
		assert.strictEqual(byId.get("e5"), null);
	});

	it("omits funes pointers for entries funes does not archive (funes_query and image-only)", () => {
		const u1: SessionEntryLike = {
			type: "message",
			id: "e0",
			message: { role: "user", content: [{ type: "image", data: "abc", mimeType: "image/png" }] },
		};
		const a1 = makeAssistant("e1", [
			{ type: "toolCall", id: "fq1", name: "funes_query", arguments: { sql: "SELECT 1" } },
		]);
		const r1 = makeToolResult("e2", "fq1", "funes_query", "row ".repeat(1000));
		const u2 = makeUser("e3", "keep me");
		const allEntries = [u1, a1, r1, u2];
		const projection: SessionProjectionLike = {
			entries: allEntries.map((entry) => ({ sourceEntry: entry, messages: [entry.message!] })),
			messages: allEntries.map((entry) => entry.message!),
		};

		const map = buildContextMap(projection, allEntries, allEntries);
		const res = resolveExcisionPlan(
			{
				ops: [
					{ op: "elide", target: 1, summary: "screenshot" },
					{ op: "elide", target: 3, summary: "funes query rows" },
				],
			},
			map,
			{ sessionId: "sess-123", includeFunesHints: true },
		);
		assert.strictEqual(res.ok, true);
		if (!res.ok) return;
		for (const draft of res.value.drafts) {
			assert.strictEqual(draft.replacement!.content.includes("funes:"), false);
		}
	});

	it("rejects eliding an assistant whose child tool result is claimed by another op", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);
		const res = resolveExcisionPlan(
			{
				ops: [
					{ op: "elide", target: 2, summary: "ran tools" },
					{ op: "drop", from: 4, to: 5 },
				],
			},
			map,
			{ sessionId: "sess-123", includeFunesHints: false },
		);
		assert.strictEqual(res.ok, false);
	});
});

describe("buildNevermindPrompt & buildRetryPrompt", () => {
	it("builds a prompt containing the rendered map, rules, and optional focus", () => {
		const { allEntries, projection } = makeFixture();
		const map = buildContextMap(projection, allEntries, allEntries);
		const prompt = buildNevermindPrompt(map, { hint: "keep schema migration", includeFunesHints: true });

		assert.match(prompt, /User focus: keep schema migration/);
		assert.match(prompt, /funes SQL query pointer/);
		assert.match(prompt, /\[edited\]/);
		assert.match(prompt, /#4\s+↳ bash/);
	});

	it("includes the previous failed response in the retry prompt", () => {
		const retry = buildRetryPrompt("ops[1] overlaps ops[0]", '{"ops":[{"op":"drop","from":1,"to":2}]}');
		assert.match(retry, /ops\[1\] overlaps ops\[0\]/);
		assert.match(retry, /"from":1,"to":2/);
	});
});
