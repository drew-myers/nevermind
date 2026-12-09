export type ItemRole =
	| "user"
	| "assistant"
	| "toolResult"
	| "custom"
	| "compaction"
	| "branchSummary"
	| "bashExecution";

export interface SessionEntryLike {
	type: string;
	id: string;
	parentId?: string | null;
	message?: Record<string, unknown>;
	targetId?: string;
	customType?: string;
	content?: unknown;
	summary?: string;
}

export interface ProjectedEntryLike {
	sourceEntry: SessionEntryLike;
	messages: readonly Record<string, unknown>[];
}

export interface SessionProjectionLike {
	entries: readonly ProjectedEntryLike[];
	messages: readonly Record<string, unknown>[];
}

export interface IndexedItem {
	index: number;
	entryId: string;
	role: ItemRole;
	editable: boolean;
	alreadyEdited: boolean;
	estimatedTokens: number;
	toolCallIds: string[];
	toolCallId: string | null;
	toolName: string | null;
	parentAssistantIndex: number | null;
	childToolResultIndices: number[];
	preview: string;
	funesSeqStart: number | null;
	funesSeqEnd: number | null;
	funesArchived: boolean;
}

export interface ContextMap {
	items: IndexedItem[];
	totalEstimatedTokens: number;
}

export function isEditableEntry(entry: SessionEntryLike): boolean {
	if (entry.type === "custom_message") return true;
	if (entry.type !== "message" || !entry.message) return false;
	const role = entry.message.role;
	return role === "user" || role === "assistant" || role === "toolResult";
}

export function formatTokens(tokens: number): string {
	if (tokens >= 1000) {
		return `${(tokens / 1000).toFixed(1)}k tok`;
	}
	return `${tokens} tok`;
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
	const cleaned = collapseWhitespace(text);
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) {
			parts.push(b.text);
		}
	}
	return parts.join("\n");
}

function summarizeToolCall(name: string, args: unknown): string {
	if (!args || typeof args !== "object") return `${name}()`;
	const a = args as Record<string, unknown>;
	const candidateKeys = ["path", "command", "pattern", "query", "sql", "url", "id", "task", "name"];
	for (const key of candidateKeys) {
		const value = a[key];
		if (typeof value === "string" && value.trim().length > 0) {
			return `${name}(${truncateText(value, 36)})`;
		}
	}
	return `${name}()`;
}

function extractToolCalls(content: unknown): Array<{ id: string; name: string; summary: string }> {
	if (!Array.isArray(content)) return [];
	const calls: Array<{ id: string; name: string; summary: string }> = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "toolCall" && typeof b.name === "string") {
			calls.push({
				id: typeof b.id === "string" ? b.id : "",
				name: b.name,
				summary: summarizeToolCall(b.name, b.arguments),
			});
		}
	}
	return calls;
}

function isFunesArchivedEntry(entry: SessionEntryLike): boolean {
	if (entry.type === "compaction" || entry.type === "branch_summary") {
		return typeof entry.summary === "string" && entry.summary.length > 0;
	}
	if (entry.type === "custom_message") {
		return extractTextFromContent(entry.content).length > 0;
	}
	if (entry.type !== "message" || !entry.message) return false;

	const msg = entry.message;
	const role = msg.role;
	if (role === "user" || role === "custom") {
		return extractTextFromContent(msg.content).length > 0;
	}
	if (role === "bashExecution") {
		return true;
	}
	if (role === "toolResult") {
		const toolName = typeof msg.toolName === "string" ? msg.toolName : null;
		return toolName !== "funes_query" && toolName !== "funes_note";
	}
	if (role === "assistant") {
		if (typeof msg.content === "string") return msg.content.length > 0;
		if (!Array.isArray(msg.content)) return false;
		for (const block of msg.content) {
			if (!block || typeof block !== "object") continue;
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) return true;
			if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.length > 0) return true;
			if (
				b.type === "toolCall" &&
				typeof b.name === "string" &&
				b.name !== "funes_query" &&
				b.name !== "funes_note"
			) {
				return true;
			}
		}
		return false;
	}
	return false;
}

function extractEmbeddedFunesRange(content: unknown): { start: number; end: number } | null {
	const text = extractTextFromContent(content);
	if (!text) return null;
	const match = /from_seq\s*:=\s*(\d+)\s*,\s*to_seq\s*:=\s*(\d+)/.exec(text);
	if (!match) return null;
	const start = Number.parseInt(match[1], 10);
	const end = Number.parseInt(match[2], 10);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null;
	return { start, end };
}

export function estimateMessageTokens(message: Record<string, unknown>): number {
	let chars = 0;
	let images = 0;

	const countContent = (content: unknown) => {
		if (typeof content === "string") {
			chars += content.length;
			return;
		}
		if (!Array.isArray(content)) return;
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string") {
				chars += b.text.length;
			} else if (b.type === "thinking" && typeof b.thinking === "string") {
				chars += b.thinking.length;
			} else if (b.type === "toolCall") {
				if (typeof b.name === "string") chars += b.name.length;
				if (b.arguments !== undefined) {
					try {
						chars += JSON.stringify(b.arguments).length;
					} catch {
						chars += 64;
					}
				}
			} else if (b.type === "image") {
				images += 1;
			}
		}
	};

	countContent(message.content);
	if (typeof message.summary === "string") chars += message.summary.length;
	if (typeof message.command === "string") chars += message.command.length;
	if (typeof message.output === "string") chars += message.output.length;

	const textTokens = chars > 0 ? Math.ceil(chars / 4) : 0;
	return Math.max(1, textTokens + images * 1600);
}

function classifyProjectedEntry(
	sourceEntry: SessionEntryLike,
	messages: readonly Record<string, unknown>[],
): { role: ItemRole; primaryMessage: Record<string, unknown> } | null {
	const nonSystem = messages.filter((m) => m.role !== "system");
	if (nonSystem.length === 0) return null;
	const primary = nonSystem[nonSystem.length - 1];

	if (sourceEntry.type === "compaction") {
		return { role: "compaction", primaryMessage: primary };
	}
	if (sourceEntry.type === "branch_summary") {
		return { role: "branchSummary", primaryMessage: primary };
	}
	if (sourceEntry.type === "custom_message") {
		return { role: "custom", primaryMessage: primary };
	}
	if (sourceEntry.type === "message") {
		const role = primary.role;
		if (role === "user") return { role: "user", primaryMessage: primary };
		if (role === "assistant") return { role: "assistant", primaryMessage: primary };
		if (role === "toolResult") return { role: "toolResult", primaryMessage: primary };
		if (role === "bashExecution") return { role: "bashExecution", primaryMessage: primary };
		if (role === "custom") return { role: "custom", primaryMessage: primary };
	}
	return null;
}

function buildPreview(role: ItemRole, message: Record<string, unknown>): string {
	if (role === "user") {
		const text = extractTextFromContent(message.content);
		return text.length > 0 ? `"${truncateText(text, 88)}"` : "(non-text user message)";
	}
	if (role === "assistant") {
		const calls = extractToolCalls(message.content);
		const text = extractTextFromContent(message.content);
		if (calls.length > 0 && text.length > 0) {
			return `${calls.map((c) => c.summary).join(", ")} — ${truncateText(text, 50)}`;
		}
		if (calls.length > 0) {
			return calls.map((c) => c.summary).join(", ");
		}
		return text.length > 0 ? truncateText(text, 90) : "(empty assistant message)";
	}
	if (role === "toolResult") {
		const text = extractTextFromContent(message.content);
		const isError = message.isError === true ? "[error] " : "";
		return `${isError}${truncateText(text || "(empty result)", 84)}`;
	}
	if (role === "bashExecution") {
		const cmd = typeof message.command === "string" ? message.command : "";
		return `$ ${truncateText(cmd, 84)}`;
	}
	if (role === "compaction" || role === "branchSummary") {
		const summary = typeof message.summary === "string" ? message.summary : extractTextFromContent(message.content);
		return truncateText(summary || "(summary)", 84);
	}
	const text = extractTextFromContent(message.content);
	return truncateText(text || "(custom message)", 84);
}

export function buildContextMap(
	projection: SessionProjectionLike,
	allEntries: readonly SessionEntryLike[],
	activeBranch: readonly SessionEntryLike[],
): ContextMap {
	const entryIndexById = new Map<string, number>();
	for (let i = 0; i < allEntries.length; i++) {
		entryIndexById.set(allEntries[i].id, i);
	}

	const editedTargetIds = new Set<string>();
	for (const entry of activeBranch) {
		if (entry.type === "context_edit" && typeof entry.targetId === "string") {
			editedTargetIds.add(entry.targetId);
		}
	}

	const items: IndexedItem[] = [];
	const lastAssistantByToolCallId = new Map<string, number>();

	for (const projected of projection.entries) {
		if (projected.messages.length === 0) continue;
		const classified = classifyProjectedEntry(projected.sourceEntry, projected.messages);
		if (!classified) continue;

		const { role, primaryMessage } = classified;
		const nonSystemMessages = projected.messages.filter((m) => m.role !== "system");
		const estimatedTokens = nonSystemMessages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

		const index = items.length + 1;
		const calls = role === "assistant" ? extractToolCalls(primaryMessage.content) : [];
		const toolCallIds = calls.map((c) => c.id).filter((id) => id.length > 0);
		for (const id of toolCallIds) {
			lastAssistantByToolCallId.set(id, index);
		}

		const toolCallId =
			role === "toolResult" && typeof primaryMessage.toolCallId === "string"
				? primaryMessage.toolCallId
				: null;
		const toolName =
			role === "toolResult" && typeof primaryMessage.toolName === "string"
				? primaryMessage.toolName
				: null;

		const parentAssistantIndex =
			role === "toolResult" && toolCallId ? (lastAssistantByToolCallId.get(toolCallId) ?? null) : null;
		if (parentAssistantIndex !== null) {
			items[parentAssistantIndex - 1].childToolResultIndices.push(index);
		}

		const rawIdx = entryIndexById.get(projected.sourceEntry.id);
		const alreadyEdited = editedTargetIds.has(projected.sourceEntry.id);
		// Matches funes's seq = entryIndex * 1000 + blockIndex convention.
		let funesSeqStart = rawIdx !== undefined ? rawIdx * 1000 : null;
		let funesSeqEnd = rawIdx !== undefined ? rawIdx * 1000 + 999 : null;
		let funesArchived = isFunesArchivedEntry(projected.sourceEntry);

		// Preserve prior funes seq coverage when an earlier fold/elide stub gets re-folded.
		if (alreadyEdited) {
			const embeddedRange = extractEmbeddedFunesRange(primaryMessage.content);
			if (embeddedRange) {
				funesSeqStart = funesSeqStart === null ? embeddedRange.start : Math.min(funesSeqStart, embeddedRange.start);
				funesSeqEnd = funesSeqEnd === null ? embeddedRange.end : Math.max(funesSeqEnd, embeddedRange.end);
				funesArchived = true;
			}
		}

		items.push({
			index,
			entryId: projected.sourceEntry.id,
			role,
			editable: isEditableEntry(projected.sourceEntry),
			alreadyEdited,
			estimatedTokens,
			toolCallIds,
			toolCallId,
			toolName,
			parentAssistantIndex,
			childToolResultIndices: [],
			preview: buildPreview(role, primaryMessage),
			funesSeqStart,
			funesSeqEnd,
			funesArchived,
		});
	}

	const totalEstimatedTokens = items.reduce((sum, item) => sum + item.estimatedTokens, 0);
	return { items, totalEstimatedTokens };
}

export function renderContextMap(map: ContextMap): string {
	const lines: string[] = [
		`Current context: ~${formatTokens(map.totalEstimatedTokens)} across ${map.items.length} visible entries`,
		"",
	];

	const indexWidth = Math.max(2, String(map.items.length).length + 1);

	for (const item of map.items) {
		const handle = `#${item.index}`.padStart(indexWidth);
		let roleLabel: string;
		if (item.role === "toolResult") {
			roleLabel = `  ↳ ${item.toolName ?? "tool"}`;
		} else if (item.role === "assistant") {
			roleLabel = "asst";
		} else if (item.role === "branchSummary") {
			roleLabel = "branch";
		} else if (item.role === "bashExecution") {
			roleLabel = "user_bash";
		} else {
			roleLabel = item.role;
		}
		const roleCol = roleLabel.slice(0, 14).padEnd(14);
		const tokCol = formatTokens(item.estimatedTokens).padStart(9);

		const flags: string[] = [];
		if (!item.editable) flags.push("pinned");
		if (item.alreadyEdited) flags.push("edited");
		const flagSuffix = flags.length > 0 ? ` [${flags.join(",")}]` : "";

		lines.push(`${handle}  ${roleCol} ${tokCol}${flagSuffix}  ${item.preview}`);
	}

	return lines.join("\n");
}
