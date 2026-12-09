import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
	type ContextMap,
	type SessionEntryLike,
	type SessionProjectionLike,
	buildContextMap,
	formatTokens,
	isEditableEntry,
} from "./context-map.ts";
import { type ReportOp, parseExcisionPlan, resolveExcisionPlan } from "./excise.ts";
import { buildNevermindPrompt, buildRetryPrompt } from "./prompt.ts";

const NEVERMIND_PROMPT_TYPE = "nevermind-prompt";
const NEVERMIND_REPORT_TYPE = "nevermind-report";

interface NevermindReportData {
	leafBefore: string | null;
	tokensBefore: number;
	tokensAfter: number;
	tokensSaved: number;
	ops: ReportOp[];
	hint: string;
}

interface PendingNevermind {
	leafBefore: string | null;
	sessionId: string;
	map: ContextMap;
	hint: string;
	includeFunesHints: boolean;
	attempts: number;
	lastResponseText: string;
	errorTurnEntryIds: Set<string>;
}

function entriesAfterLeaf(branch: readonly SessionEntry[], leafBefore: string | null): SessionEntry[] {
	if (leafBefore === null) return [...branch];
	const idx = branch.findIndex((entry) => entry.id === leafBefore);
	if (idx === -1) return [];
	return branch.slice(idx + 1);
}

function collectPromptEntryIds(branch: readonly SessionEntry[], leafBefore: string | null): string[] {
	const ids: string[] = [];
	for (const entry of entriesAfterLeaf(branch, leafBefore)) {
		if (entry.type === "custom_message" && entry.customType === NEVERMIND_PROMPT_TYPE) {
			ids.push(entry.id);
		}
	}
	return ids;
}

function hasCompactionAfterLeaf(branch: readonly SessionEntry[], leafBefore: string | null): boolean {
	return entriesAfterLeaf(branch, leafBefore).some((entry) => entry.type === "compaction");
}

function makeEraseDrafts(ids: Iterable<string>) {
	const seen = new Set<string>();
	const drafts: Array<{ type: "context_edit"; targetId: string; replacement: null }> = [];
	for (const id of ids) {
		if (!id || seen.has(id)) continue;
		seen.add(id);
		drafts.push({
			type: "context_edit",
			targetId: id,
			replacement: null,
		});
	}
	return drafts;
}

function extractTextFromMessage(msg: Record<string, unknown>): string {
	if (typeof msg.content === "string") return msg.content;
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.filter(
			(block): block is { type: "text"; text: string } =>
				Boolean(block && typeof block === "object" && block.type === "text" && typeof block.text === "string"),
		)
		.map((block) => block.text)
		.join("\n");
}

function hasConversationAfterReport(entries: readonly SessionEntry[]): boolean {
	for (const entry of entries) {
		if (isEditableEntry(entry as unknown as SessionEntryLike)) return true;
		if (entry.type === "compaction" || entry.type === "branch_summary") return true;
		if (entry.type === "message") {
			const msg = entry.message as unknown as Record<string, unknown>;
			if (msg.role === "bashExecution") return true;
		}
	}
	return false;
}

function formatPercentSaved(before: number, saved: number): string {
	if (before <= 0) return "0%";
	return `${Math.round((saved / before) * 100)}%`;
}

export default function (pi: ExtensionAPI) {
	let pending: PendingNevermind | null = null;

	pi.registerEntryRenderer<NevermindReportData>(NEVERMIND_REPORT_TYPE, (entry, { expanded }, theme) => {
		const data = entry.data;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		if (!data) {
			box.addChild(new Text(`${theme.fg("accent", "[nevermind]")} context pruned`, 0, 0));
			return box;
		}

		const pct = formatPercentSaved(data.tokensBefore, data.tokensSaved);
		const header = `${theme.fg("accent", "[nevermind]")} ~${formatTokens(data.tokensBefore)} -> ~${formatTokens(data.tokensAfter)} (-${pct})`;
		box.addChild(new Text(header, 0, 0));

		const visibleOps = expanded ? data.ops : data.ops.slice(0, 6);
		for (const op of visibleOps) {
			const opCol = op.op.padEnd(5);
			const rangeCol = op.range.padEnd(9);
			const savedCol = `(-${formatTokens(op.tokensSaved)})`.padStart(12);
			const note = expanded || op.note.length <= 72 ? op.note : `${op.note.slice(0, 71)}…`;
			box.addChild(new Text(theme.fg("dim", `  ${opCol} ${rangeCol} ${savedCol}  ${note}`), 0, 0));
		}

		if (!expanded && data.ops.length > visibleOps.length) {
			box.addChild(
				new Text(theme.fg("dim", `  … and ${data.ops.length - visibleOps.length} more (expand to view)`), 0, 0),
			);
		}

		if (expanded && data.hint) {
			box.addChild(new Text(theme.fg("dim", `  focus: ${data.hint}`), 0, 0));
		}

		return box;
	});

	const clearPending = (ctx?: { hasUI: boolean; ui: { setWorkingMessage: (msg?: string) => void } }) => {
		if (pending === null) return;
		pending = null;
		if (ctx?.hasUI) ctx.ui.setWorkingMessage();
	};

	const notify = (
		ctx: { hasUI: boolean; ui: { notify: (msg: string, level: "info" | "warning" | "error") => void } },
		message: string,
		level: "info" | "warning" | "error",
	) => {
		if (ctx.hasUI) ctx.ui.notify(message, level);
	};

	// Suppress the raw JSON plan while it streams in the TUI.
	pi.registerMarkdownTransformer(
		(markdown, context) => {
			if (pending !== null && context.isStreaming) {
				return "";
			}
			return markdown;
		},
		{ messageTypes: ["assistant"] },
	);

	pi.on("session_start", (_event, ctx) => {
		clearPending(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		clearPending(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		clearPending(ctx);
	});

	// Capture the raw JSON plan in memory and strip assistant text/thinking before Pi renders or persists it.
	pi.on("message_end", async (event) => {
		if (pending === null) return;
		if (event.message.role !== "assistant") return;

		const msg = event.message as unknown as Record<string, unknown>;
		const captured = extractTextFromMessage(msg);
		if (captured) {
			pending.lastResponseText = captured;
		}

		const remainingContent = Array.isArray(msg.content)
			? msg.content.filter(
					(block) => Boolean(block && typeof block === "object" && (block as { type?: string }).type === "toolCall"),
				)
			: [];

		return {
			message: {
				...event.message,
				content: remainingContent,
			},
		};
	});

	pi.on("tool_call", async () => {
		if (pending !== null) {
			return {
				block: true,
				reason: 'Tools are disabled during /nevermind. Output ONLY a JSON object of the form {"ops": [...]}.',
			};
		}
	});

	// Apply the excision plan in turn_end so it settles before post-response auto-compaction
	// and before any queued steering/follow-up user messages run.
	pi.on("turn_end", async (event, ctx) => {
		if (pending === null) return;

		// Preserve pending state and the prompt on provider errors so Pi's built-in auto-retry can recover.
		if (event.outcome === "error") {
			if (event.messageEntryId) pending.errorTurnEntryIds.add(event.messageEntryId);
			for (const id of event.toolResultEntryIds) pending.errorTurnEntryIds.add(id);
			return;
		}

		const branch = ctx.sessionManager.getBranch();
		const promptIds = collectPromptEntryIds(branch, pending.leafBefore);
		const allEphemeralIds = [
			...promptIds,
			...pending.errorTurnEntryIds,
			event.messageEntryId,
			...event.toolResultEntryIds,
		];

		if (event.outcome === "aborted") {
			clearPending(ctx);
			notify(ctx, "nevermind cancelled; context unchanged.", "info");
			return {
				entries: [...event.entries, ...makeEraseDrafts(allEphemeralIds)],
				continue: false,
			};
		}

		if (hasCompactionAfterLeaf(branch, pending.leafBefore)) {
			clearPending(ctx);
			notify(ctx, "nevermind skipped: compaction ran before edits could be applied.", "warning");
			return {
				entries: [...event.entries, ...makeEraseDrafts(allEphemeralIds)],
				continue: false,
			};
		}

		const responseText =
			pending.lastResponseText || extractTextFromMessage(event.message as unknown as Record<string, unknown>);
		const parsed = parseExcisionPlan(responseText);
		const resolved = parsed.ok
			? resolveExcisionPlan(parsed.value, pending.map, {
					sessionId: pending.sessionId,
					includeFunesHints: pending.includeFunesHints,
				})
			: parsed;

		if (!resolved.ok) {
			if (pending.attempts < 1) {
				pending.attempts += 1;
				const failedResponse = pending.lastResponseText;
				pending.lastResponseText = "";
				// Erase the failed assistant turn and any blocked tool results before retrying.
				const failedTurnIds = [...pending.errorTurnEntryIds, event.messageEntryId, ...event.toolResultEntryIds];
				pending.errorTurnEntryIds.clear();
				return {
					entries: [
						...event.entries,
						...makeEraseDrafts(failedTurnIds),
						{
							type: "custom_message" as const,
							customType: NEVERMIND_PROMPT_TYPE,
							content: buildRetryPrompt(resolved.error, failedResponse),
							display: false,
						},
					],
					continue: true,
				};
			}

			clearPending(ctx);
			notify(ctx, `nevermind failed: ${resolved.error}`, "error");
			return {
				entries: [...event.entries, ...makeEraseDrafts(allEphemeralIds)],
				continue: false,
			};
		}

		const liveEntryIds = new Set(event.context.contextEntries.map((entry) => entry.sourceEntry.id));
		const hasMissingTarget = resolved.value.drafts.some((draft) => !liveEntryIds.has(draft.targetId));
		if (hasMissingTarget) {
			clearPending(ctx);
			notify(ctx, "nevermind skipped: context changed while planning.", "warning");
			return {
				entries: [...event.entries, ...makeEraseDrafts(allEphemeralIds)],
				continue: false,
			};
		}

		const current = pending;
		clearPending(ctx);

		if (resolved.value.drafts.length === 0) {
			notify(ctx, "nevermind: nothing to excise — context unchanged.", "info");
			return {
				entries: [...event.entries, ...makeEraseDrafts(allEphemeralIds)],
				continue: false,
			};
		}

		const reportData: NevermindReportData = {
			leafBefore: current.leafBefore,
			tokensBefore: resolved.value.tokensBefore,
			tokensAfter: resolved.value.tokensAfter,
			tokensSaved: resolved.value.tokensSaved,
			ops: resolved.value.reportOps,
			hint: current.hint,
		};

		return {
			entries: [
				...event.entries,
				...resolved.value.drafts,
				...makeEraseDrafts(allEphemeralIds),
				{
					type: "custom" as const,
					customType: NEVERMIND_REPORT_TYPE,
					data: reportData,
				},
			],
			continue: false,
		};
	});

	// Fallback cleanup when a provider error exhausts auto-retry or run startup fails before turn_end completes.
	pi.on("agent_before_settle", async (event, ctx) => {
		if (pending === null) return;

		const branch = ctx.sessionManager.getBranch();
		const eraseIds = [...collectPromptEntryIds(branch, pending.leafBefore), ...pending.errorTurnEntryIds];
		clearPending(ctx);
		notify(
			ctx,
			event.outcome === "aborted" ? "nevermind cancelled; context unchanged." : "nevermind failed; context unchanged.",
			"info",
		);

		return {
			entries: [...event.entries, ...makeEraseDrafts(eraseIds)],
			continue: false,
		};
	});

	pi.registerCommand("nevermind", {
		description: "Let the model selectively drop, fold, or elide entries from its own context (or '/nevermind undo')",
		handler: async (args, ctx) => {
			await ctx.waitForIdle();

			const trimmed = args.trim();
			if (trimmed.toLowerCase() === "undo") {
				const branch = ctx.sessionManager.getBranch();
				let lastReportIdx = -1;
				for (let i = branch.length - 1; i >= 0; i--) {
					const entry = branch[i];
					if (entry.type === "custom" && entry.customType === NEVERMIND_REPORT_TYPE) {
						lastReportIdx = i;
						break;
					}
				}
				if (lastReportIdx === -1) {
					notify(ctx, "No /nevermind run on this branch to undo.", "info");
					return;
				}

				const reportEntry = branch[lastReportIdx];
				const data =
					reportEntry.type === "custom" ? (reportEntry.data as NevermindReportData | undefined) : undefined;
				if (!data?.leafBefore) {
					notify(ctx, "Cannot undo: missing pre-excision tree anchor.", "warning");
					return;
				}

				if (hasConversationAfterReport(branch.slice(lastReportIdx + 1))) {
					notify(
						ctx,
						"New messages were added after /nevermind. Use /tree to restore an earlier branch, or query funes for excised details.",
						"warning",
					);
					return;
				}

				const leafEntry = branch.find((entry) => entry.id === data.leafBefore);
				const leafIsUserMessage =
					leafEntry?.type === "message" &&
					(leafEntry.message as unknown as Record<string, unknown>).role === "user";

				const nav = await ctx.navigateTree(data.leafBefore, { summarize: false });
				if (!nav.cancelled) {
					notify(
						ctx,
						leafIsUserMessage
							? "Undid last /nevermind — pre-excision user prompt restored to the editor."
							: "Undid last /nevermind — restored original context.",
						"info",
					);
				}
				return;
			}

			if (pending !== null) {
				notify(ctx, "A /nevermind run is already in progress.", "warning");
				return;
			}

			const projection = ctx.sessionManager.buildSessionProjection() as unknown as SessionProjectionLike;
			const allEntries = ctx.sessionManager.getEntries() as unknown as SessionEntryLike[];
			const branch = ctx.sessionManager.getBranch() as unknown as SessionEntryLike[];
			const map = buildContextMap(projection, allEntries, branch);

			if (!map.items.some((item) => item.editable)) {
				notify(ctx, "Nothing editable in context yet.", "info");
				return;
			}

			const includeFunesHints = pi.getActiveTools().includes("funes_query");
			pending = {
				leafBefore: ctx.sessionManager.getLeafId(),
				sessionId: ctx.sessionManager.getSessionId(),
				map,
				hint: trimmed,
				includeFunesHints,
				attempts: 0,
				lastResponseText: "",
				errorTurnEntryIds: new Set(),
			};

			if (ctx.hasUI) {
				ctx.ui.setWorkingMessage("Pruning context…");
			}

			pi.sendMessage(
				{
					customType: NEVERMIND_PROMPT_TYPE,
					content: buildNevermindPrompt(map, { hint: trimmed, includeFunesHints }),
					display: false,
				},
				{ triggerTurn: true },
			);
		},
	});
}
