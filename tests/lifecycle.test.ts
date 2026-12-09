import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-tui") {
			return { url: "data:text/javascript,export class Box { addChild() {} } export class Text {}", shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
});

const { default: registerNevermind } = await import("../src/index.ts");

interface MockEntry {
	type: string;
	id: string;
	customType?: string;
	content?: unknown;
	data?: unknown;
	targetId?: string;
	summary?: string;
	message?: Record<string, unknown>;
}

function createHarness(initialEntries: MockEntry[]) {
	const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<any> | any>>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const transformers: Array<(markdown: string, ctx: any) => string> = [];
	const sentMessages: Array<{ message: any; options: any }> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const workingMessages: Array<string | undefined> = [];
	const navigatedTargets: string[] = [];

	const branch: MockEntry[] = [...initialEntries];
	let nextId = 100;

	const makeProjection = () => {
		const entries = branch
			.filter((e) => e.type === "message" || e.type === "custom_message" || e.type === "compaction")
			.map((entry) => ({
				sourceEntry: entry,
				messages:
					entry.type === "message" && entry.message
						? [entry.message]
						: entry.type === "custom_message"
							? [{ role: "custom", customType: entry.customType, content: entry.content }]
							: [{ role: "compactionSummary", summary: entry.summary ?? "" }],
			}));
		return {
			entries,
			messages: entries.flatMap((e) => e.messages),
		};
	};

	const api: any = {
		registerEntryRenderer() {},
		registerMarkdownTransformer(fn: (markdown: string, ctx: any) => string) {
			transformers.push(fn);
		},
		on(event: string, fn: (event: any, ctx: any) => any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) {
			commands.set(name, def);
		},
		getActiveTools() {
			return ["read", "bash", "funes_query"];
		},
		sendMessage(message: any, options: any) {
			sentMessages.push({ message, options });
			branch.push({
				type: "custom_message",
				id: `prompt_${nextId++}`,
				customType: message.customType,
				content: message.content,
			});
		},
	};

	const ctx: any = {
		hasUI: true,
		ui: {
			notify(message: string, level: string) {
				notifications.push({ message, level });
			},
			setWorkingMessage(msg?: string) {
				workingMessages.push(msg);
			},
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getLeafId: () => (branch.length > 0 ? branch[branch.length - 1].id : null),
			getSessionId: () => "sess-life",
			buildSessionProjection: makeProjection,
		},
		async waitForIdle() {},
		async navigateTree(targetId: string) {
			navigatedTargets.push(targetId);
			return { cancelled: false };
		},
	};

	registerNevermind(api);

	const emit = async (eventName: string, event: any) => {
		const list = handlers.get(eventName) ?? [];
		let result: any;
		for (const fn of list) {
			const res = await fn(event, ctx);
			if (res !== undefined) result = res;
		}
		return result;
	};

	return {
		branch,
		commands,
		transformers,
		sentMessages,
		notifications,
		workingMessages,
		navigatedTargets,
		ctx,
		emit,
		makeProjection,
	};
}

function baseEntries(): MockEntry[] {
	return [
		{ type: "message", id: "e1", message: { role: "user", content: "Fix the flaky test" } },
		{
			type: "message",
			id: "e2",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }],
			},
		},
		{
			type: "message",
			id: "e3",
			message: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				content: [{ type: "text", text: "x".repeat(4000) }],
			},
		},
		{ type: "message", id: "e4", message: { role: "assistant", content: [{ type: "text", text: "Fixed it." }] } },
	];
}

describe("nevermind lifecycle", () => {
	it("applies plan in turn_end, strips streamed JSON, and does not affect a queued user turn", async () => {
		const h = createHarness(baseEntries());
		await h.commands.get("nevermind")!.handler("", h.ctx);

		assert.strictEqual(h.sentMessages.length, 1);
		assert.strictEqual(h.workingMessages.at(-1), "Pruning context…");
		assert.strictEqual(h.transformers[0]('{"ops":[]}', { isStreaming: true }), "");

		// Simulate user queuing a message while /nevermind is in flight.
		h.branch.push({ type: "message", id: "u_queued", message: { role: "user", content: "Now run tests" } });

		const assistantMsg = {
			role: "assistant",
			content: [{ type: "text", text: JSON.stringify({ ops: [{ op: "elide", target: 3, summary: "read a.ts" }] }) }],
		};
		const endRes = await h.emit("message_end", { type: "message_end", message: assistantMsg });
		assert.deepStrictEqual(endRes.message.content, []);

		h.branch.push({ type: "message", id: "a_nm", message: endRes.message });
		const turnRes = await h.emit("turn_end", {
			type: "turn_end",
			outcome: "completed",
			message: endRes.message,
			messageEntryId: "a_nm",
			toolResultEntryIds: [],
			entries: [],
			context: { contextEntries: h.makeProjection().entries },
		});

		assert.strictEqual(turnRes.continue, false);
		assert.strictEqual(h.workingMessages.at(-1), undefined);

		const erasedIds = turnRes.entries
			.filter((d: any) => d.type === "context_edit" && d.replacement === null)
			.map((d: any) => d.targetId);
		assert.strictEqual(erasedIds.includes("u_queued"), false);
		assert.strictEqual(erasedIds.includes("a_nm"), true);
		assert.strictEqual(erasedIds.some((id: string) => id.startsWith("prompt_")), true);

		const report = turnRes.entries.find((d: any) => d.type === "custom" && d.customType === "nevermind-report");
		assert.notStrictEqual(report, undefined);

		// Next queued turn runs completely untouched by nevermind.
		const toolDecision = await h.emit("tool_call", { type: "tool_call" });
		assert.strictEqual(toolDecision, undefined);
		const normalAssistant = { role: "assistant", content: [{ type: "text", text: "Running tests now." }] };
		const normalEnd = await h.emit("message_end", { type: "message_end", message: normalAssistant });
		assert.strictEqual(normalEnd, undefined);
	});

	it("erases both assistant and blocked tool results on retry and includes previous response", async () => {
		const h = createHarness(baseEntries());
		await h.commands.get("nevermind")!.handler("", h.ctx);

		const blocked = await h.emit("tool_call", { type: "tool_call" });
		assert.strictEqual(blocked.block, true);

		const badMsg = {
			role: "assistant",
			content: [
				{ type: "text", text: '{"ops": [{"op": "drop", "from": 99, "to": 100}]}' },
				{ type: "toolCall", id: "blocked_1", name: "read", arguments: {} },
			],
		};
		const endRes = await h.emit("message_end", { type: "message_end", message: badMsg });
		// Tool call block is preserved while text is stripped.
		assert.strictEqual(endRes.message.content.length, 1);
		assert.strictEqual(endRes.message.content[0].type, "toolCall");

		h.branch.push({ type: "message", id: "a_bad", message: endRes.message });
		h.branch.push({
			type: "message",
			id: "tr_bad",
			message: { role: "toolResult", toolCallId: "blocked_1", toolName: "read", content: "blocked" },
		});

		const retryRes = await h.emit("turn_end", {
			type: "turn_end",
			outcome: "completed",
			message: endRes.message,
			messageEntryId: "a_bad",
			toolResultEntryIds: ["tr_bad"],
			entries: [],
			context: { contextEntries: h.makeProjection().entries },
		});

		assert.strictEqual(retryRes.continue, true);
		const erasedIds = retryRes.entries
			.filter((d: any) => d.type === "context_edit" && d.replacement === null)
			.map((d: any) => d.targetId);
		assert.deepStrictEqual(erasedIds, ["a_bad", "tr_bad"]);

		const retryPrompt = retryRes.entries.find((d: any) => d.type === "custom_message");
		assert.match(retryPrompt.content, /"from": 99/);
	});

	it("preserves pending state on transient provider errors and cleans up in agent_before_settle if unrecovered", async () => {
		const h = createHarness(baseEntries());
		await h.commands.get("nevermind")!.handler("", h.ctx);

		h.branch.push({ type: "message", id: "a_err", message: { role: "assistant", content: [], stopReason: "error" } });
		const errTurn = await h.emit("turn_end", {
			type: "turn_end",
			outcome: "error",
			message: { role: "assistant", content: [], stopReason: "error" },
			messageEntryId: "a_err",
			toolResultEntryIds: [],
			entries: [],
			context: { contextEntries: h.makeProjection().entries },
		});
		// Must not clear pending or erase prompt so Pi auto-retry can run.
		assert.strictEqual(errTurn, undefined);

		// If auto-retry exhausts, agent_before_settle cleans up prompt + error turn.
		const settleRes = await h.emit("agent_before_settle", {
			type: "agent_before_settle",
			outcome: "error",
			entries: [],
			context: { contextEntries: h.makeProjection().entries },
		});
		const erasedIds = settleRes.entries.map((d: any) => d.targetId);
		assert.strictEqual(erasedIds.includes("a_err"), true);
		assert.strictEqual(erasedIds.some((id: string) => id.startsWith("prompt_")), true);
		assert.strictEqual(h.workingMessages.at(-1), undefined);
	});

	it("skips excision safely if compaction ran after leafBefore", async () => {
		const h = createHarness(baseEntries());
		await h.commands.get("nevermind")!.handler("", h.ctx);

		h.branch.push({ type: "compaction", id: "comp_1", summary: "auto compacted" });
		const goodMsg = {
			role: "assistant",
			content: [{ type: "text", text: JSON.stringify({ ops: [{ op: "elide", target: 3, summary: "read a.ts" }] }) }],
		};
		const endRes = await h.emit("message_end", { type: "message_end", message: goodMsg });
		h.branch.push({ type: "message", id: "a_comp", message: endRes.message });

		const turnRes = await h.emit("turn_end", {
			type: "turn_end",
			outcome: "completed",
			message: endRes.message,
			messageEntryId: "a_comp",
			toolResultEntryIds: [],
			entries: [],
			context: { contextEntries: h.makeProjection().entries },
		});

		assert.strictEqual(turnRes.continue, false);
		assert.strictEqual(
			turnRes.entries.some((d: any) => d.targetId === "e3"),
			false,
		);
		assert.match(h.notifications.at(-1)!.message, /compaction ran/);
	});

	it("blocks undo after bashExecution or compaction entries", async () => {
		const entries: MockEntry[] = [
			...baseEntries(),
			{
				type: "custom",
				id: "rep1",
				customType: "nevermind-report",
				data: { leafBefore: "e4", tokensBefore: 2000, tokensAfter: 500, tokensSaved: 1500, ops: [], hint: "" },
			},
			{ type: "message", id: "b1", message: { role: "bashExecution", command: "ls", output: "ok" } },
		];
		const h = createHarness(entries);
		await h.commands.get("nevermind")!.handler("undo", h.ctx);

		assert.strictEqual(h.navigatedTargets.length, 0);
		assert.match(h.notifications.at(-1)!.message, /New messages were added/);
	});
});
