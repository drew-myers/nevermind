import { type ContextMap, type IndexedItem, formatTokens } from "./context-map.ts";

export interface DropOp {
	op: "drop";
	from: number;
	to: number;
	reason?: string;
}

export interface ElideOp {
	op: "elide";
	target: number;
	summary: string;
}

export interface FoldOp {
	op: "fold";
	from: number;
	to: number;
	summary: string;
}

export type ExcisionOp = DropOp | ElideOp | FoldOp;

export interface ExcisionPlan {
	ops: ExcisionOp[];
}

export interface ContextEditDraft {
	type: "context_edit";
	targetId: string;
	replacement: { content: string } | null;
}

export interface ReportOp {
	op: "drop" | "elide" | "fold";
	range: string;
	tokensSaved: number;
	note: string;
}

export interface ResolvedExcision {
	drafts: ContextEditDraft[];
	reportOps: ReportOp[];
	tokensBefore: number;
	tokensAfter: number;
	tokensSaved: number;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

interface DecisionOmit {
	kind: "omit";
}

interface DecisionReplace {
	kind: "replace";
	content: string;
}

type ItemDecision = DecisionOmit | DecisionReplace;

function parseIndex(value: unknown, field: string): ParseResult<number> {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
		return { ok: true, value };
	}
	if (typeof value === "string") {
		const cleaned = value.trim().replace(/^#/, "");
		if (/^\d+$/.test(cleaned)) {
			const parsed = Number.parseInt(cleaned, 10);
			if (parsed >= 1) return { ok: true, value: parsed };
		}
	}
	return { ok: false, error: `Invalid ${field}: expected a positive integer entry index.` };
}

function extractBalancedJsonObject(text: string): string | null {
	let planCandidate: string | null = null;
	let fallbackCandidate: string | null = null;

	for (let start = 0; start < text.length; start++) {
		if (text[start] !== "{") continue;
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = start; i < text.length; i++) {
			const ch = text[i];
			if (inString) {
				if (escaped) {
					escaped = false;
				} else if (ch === "\\") {
					escaped = true;
				} else if (ch === '"') {
					inString = false;
				}
				continue;
			}
			if (ch === '"') {
				inString = true;
			} else if (ch === "{") {
				depth += 1;
			} else if (ch === "}") {
				depth -= 1;
				if (depth === 0) {
					const slice = text.slice(start, i + 1);
					try {
						const parsed = JSON.parse(slice) as unknown;
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
							if (Array.isArray((parsed as Record<string, unknown>).ops)) {
								planCandidate = slice;
							} else {
								fallbackCandidate = slice;
							}
							// Skip past the parsed top-level object so nested objects do not overwrite it.
							start = i;
						}
					} catch {
						// Ignore non-JSON brace blocks.
					}
					break;
				}
			}
		}
	}

	return planCandidate ?? fallbackCandidate;
}

function extractJsonPayload(rawText: string): unknown | null {
	const trimmed = rawText.trim();
	if (trimmed.length === 0) return null;

	try {
		return JSON.parse(trimmed);
	} catch {
		// Fall through to fenced or embedded JSON extraction.
	}

	const fenceMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
	for (let i = fenceMatches.length - 1; i >= 0; i--) {
		const body = fenceMatches[i][1]?.trim();
		if (!body) continue;
		try {
			return JSON.parse(body);
		} catch {
			// Keep checking earlier fences.
		}
	}

	const balanced = extractBalancedJsonObject(trimmed);
	if (balanced) {
		try {
			return JSON.parse(balanced);
		} catch {
			return null;
		}
	}
	return null;
}

export function parseExcisionPlan(rawText: string): ParseResult<ExcisionPlan> {
	const parsed = extractJsonPayload(rawText);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, error: 'Expected a JSON object with an "ops" array.' };
	}

	const rawOps = (parsed as Record<string, unknown>).ops;
	if (!Array.isArray(rawOps)) {
		return { ok: false, error: 'Missing or invalid "ops" array in JSON response.' };
	}

	const ops: ExcisionOp[] = [];
	for (let i = 0; i < rawOps.length; i++) {
		const entry = rawOps[i];
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return { ok: false, error: `ops[${i}] must be an object.` };
		}
		const obj = entry as Record<string, unknown>;
		const op = obj.op;

		if (op === "drop") {
			const hasTarget = obj.target !== undefined && obj.from === undefined;
			const fromRes = parseIndex(hasTarget ? obj.target : obj.from, `ops[${i}].from`);
			if (!fromRes.ok) return fromRes;
			const toRes = parseIndex(hasTarget ? obj.target : (obj.to ?? obj.from), `ops[${i}].to`);
			if (!toRes.ok) return toRes;
			if (fromRes.value > toRes.value) {
				return { ok: false, error: `ops[${i}]: "from" (${fromRes.value}) cannot exceed "to" (${toRes.value}).` };
			}
			const reason = typeof obj.reason === "string" && obj.reason.trim().length > 0 ? obj.reason.trim() : undefined;
			ops.push({ op: "drop", from: fromRes.value, to: toRes.value, reason });
		} else if (op === "elide") {
			const rawTarget = obj.target !== undefined ? obj.target : obj.from;
			const targetRes = parseIndex(rawTarget, `ops[${i}].target`);
			if (!targetRes.ok) return targetRes;
			if (obj.target === undefined && obj.to !== undefined) {
				const toRes = parseIndex(obj.to, `ops[${i}].to`);
				if (!toRes.ok) return toRes;
				if (toRes.value !== targetRes.value) {
					return { ok: false, error: `ops[${i}]: "elide" targets a single entry; use "fold" for a range.` };
				}
			}
			if (typeof obj.summary !== "string" || obj.summary.trim().length === 0) {
				return { ok: false, error: `ops[${i}]: "elide" requires a non-empty "summary".` };
			}
			ops.push({ op: "elide", target: targetRes.value, summary: obj.summary.trim() });
		} else if (op === "fold") {
			const hasTarget = obj.target !== undefined && obj.from === undefined;
			const fromRes = parseIndex(hasTarget ? obj.target : obj.from, `ops[${i}].from`);
			if (!fromRes.ok) return fromRes;
			const toRes = parseIndex(hasTarget ? obj.target : (obj.to ?? obj.from), `ops[${i}].to`);
			if (!toRes.ok) return toRes;
			if (fromRes.value > toRes.value) {
				return { ok: false, error: `ops[${i}]: "from" (${fromRes.value}) cannot exceed "to" (${toRes.value}).` };
			}
			if (typeof obj.summary !== "string" || obj.summary.trim().length === 0) {
				return { ok: false, error: `ops[${i}]: "fold" requires a non-empty "summary".` };
			}
			ops.push({ op: "fold", from: fromRes.value, to: toRes.value, summary: obj.summary.trim() });
		} else {
			return { ok: false, error: `ops[${i}]: unknown op "${String(op)}". Expected "drop", "elide", or "fold".` };
		}
	}

	return { ok: true, value: { ops } };
}

function estimateStringTokens(text: string): number {
	return Math.max(1, Math.ceil(text.length / 4));
}

function formatFunesPointer(
	items: readonly IndexedItem[],
	sessionId: string,
	includeFunesHints: boolean,
): string {
	if (!includeFunesHints || !sessionId) return "";
	let minSeq: number | null = null;
	let maxSeq: number | null = null;
	for (const item of items) {
		if (!item.funesArchived) continue;
		if (item.funesSeqStart !== null) {
			minSeq = minSeq === null ? item.funesSeqStart : Math.min(minSeq, item.funesSeqStart);
		}
		if (item.funesSeqEnd !== null) {
			maxSeq = maxSeq === null ? item.funesSeqEnd : Math.max(maxSeq, item.funesSeqEnd);
		}
	}
	if (minSeq === null || maxSeq === null) return "";
	const safeSessionId = sessionId.replace(/'/g, "''");
	return ` | funes: SELECT * FROM read_session('pi', '${safeSessionId}', from_seq:=${minSeq}, to_seq:=${maxSeq}, max_chars:=NULL)`;
}

function formatRange(from: number, to: number): string {
	return from === to ? `#${from}` : `#${from}..#${to}`;
}

export function resolveExcisionPlan(
	plan: ExcisionPlan,
	map: ContextMap,
	options: { sessionId: string; includeFunesHints: boolean },
): ParseResult<ResolvedExcision> {
	const count = map.items.length;
	const itemAt = (idx: number): IndexedItem => map.items[idx - 1];

	if (plan.ops.length === 0) {
		return {
			ok: true,
			value: {
				drafts: [],
				reportOps: [],
				tokensBefore: map.totalEstimatedTokens,
				tokensAfter: map.totalEstimatedTokens,
				tokensSaved: 0,
			},
		};
	}

	// Validate bounds, editability, and raw overlap before expanding tool pairings.
	const claimedByOp = new Map<number, number>();
	for (let opIdx = 0; opIdx < plan.ops.length; opIdx++) {
		const op = plan.ops[opIdx];
		const start = op.op === "elide" ? op.target : op.from;
		const end = op.op === "elide" ? op.target : op.to;

		if (start < 1 || end > count) {
			return {
				ok: false,
				error: `ops[${opIdx}] references ${formatRange(start, end)}, outside valid range #1..#${count}.`,
			};
		}

		for (let idx = start; idx <= end; idx++) {
			const item = itemAt(idx);
			if (!item.editable) {
				return {
					ok: false,
					error: `ops[${opIdx}] targets #${idx} (${item.role}), which is pinned and cannot be edited.`,
				};
			}
			const existing = claimedByOp.get(idx);
			if (existing !== undefined) {
				return {
					ok: false,
					error: `ops[${opIdx}] overlaps with ops[${existing}] at #${idx}. Operations must not overlap.`,
				};
			}
			claimedByOp.set(idx, opIdx);
		}
	}

	const decisions = new Map<number, ItemDecision>();
	const reportOps: ReportOp[] = [];

	// Expand a span to include every child toolResult belonging to an assistant in the span.
	const expandWithChildren = (indices: Iterable<number>): ParseResult<Set<number>> => {
		const expanded = new Set<number>(indices);
		const queue = [...expanded];
		while (queue.length > 0) {
			const idx = queue.pop()!;
			const item = itemAt(idx);
			for (const childIdx of item.childToolResultIndices) {
				if (!expanded.has(childIdx)) {
					if (!itemAt(childIdx).editable) {
						return {
							ok: false,
							error: `Cannot omit #${idx} because its paired tool result #${childIdx} is pinned.`,
						};
					}
					expanded.add(childIdx);
					queue.push(childIdx);
				}
			}
		}
		return { ok: true, value: expanded };
	};

	// Track which drop/fold spans include which items so tool-result orphan checks see the full batch.
	const spanRemovals = new Set<number>();
	const expandedSpans: Array<{ op: DropOp | FoldOp; indices: Set<number> }> = [];

	for (const op of plan.ops) {
		if (op.op === "elide") continue;
		const raw: number[] = [];
		for (let idx = op.from; idx <= op.to; idx++) raw.push(idx);
		const expandedRes = expandWithChildren(raw);
		if (!expandedRes.ok) return expandedRes;
		for (const idx of expandedRes.value) spanRemovals.add(idx);
		expandedSpans.push({ op, indices: expandedRes.value });
	}

	// Pre-compute elide stubs so zero-savings elides are skipped before checking tool-result pairings.
	const pendingElides = new Map<number, { op: ElideOp; stub: string; beforeTokens: number; stubTokens: number }>();
	const elidedAssistants = new Set<number>();
	for (let opIdx = 0; opIdx < plan.ops.length; opIdx++) {
		const op = plan.ops[opIdx];
		if (op.op !== "elide") continue;
		if (spanRemovals.has(op.target)) continue;

		const item = itemAt(op.target);
		const affectedItems = [item, ...item.childToolResultIndices.map(itemAt)];
		const beforeTokens = affectedItems.reduce((sum, entry) => sum + entry.estimatedTokens, 0);
		const pointer = formatFunesPointer(affectedItems, options.sessionId, options.includeFunesHints);
		const stub = `[elided ${formatTokens(beforeTokens)}: ${op.summary}${pointer}]`;
		const stubTokens = estimateStringTokens(stub);

		if (stubTokens >= beforeTokens) continue;

		if (item.role === "assistant" && item.childToolResultIndices.length > 0) {
			for (const childIdx of item.childToolResultIndices) {
				if (!itemAt(childIdx).editable) {
					return {
						ok: false,
						error: `ops[${opIdx}] cannot elide #${op.target} because its paired tool result #${childIdx} is pinned.`,
					};
				}
				if (spanRemovals.has(childIdx)) {
					return {
						ok: false,
						error: `ops[${opIdx}] elides #${op.target}, whose tool result #${childIdx} is in another operation. Combine them into one fold or drop.`,
					};
				}
			}
			elidedAssistants.add(op.target);
			for (const childIdx of item.childToolResultIndices) {
				spanRemovals.add(childIdx);
			}
		}

		pendingElides.set(op.target, { op, stub, beforeTokens, stubTokens });
	}

	const parentRemovedOrReplaced = (item: IndexedItem): boolean => {
		if (item.parentAssistantIndex === null) return true;
		return spanRemovals.has(item.parentAssistantIndex) || elidedAssistants.has(item.parentAssistantIndex);
	};

	// Resolve drop and fold ops.
	for (const { op, indices } of expandedSpans) {
		const sorted = [...indices].sort((a, b) => a - b);
		const spanItems = sorted.map(itemAt);
		const spanTokens = spanItems.reduce((sum, item) => sum + item.estimatedTokens, 0);

		if (op.op === "drop") {
			let stubTokens = 0;
			let appliedCount = 0;
			for (const idx of sorted) {
				const item = itemAt(idx);
				if (item.role === "toolResult" && !parentRemovedOrReplaced(item)) {
					// Keep the toolCall/toolResult contract valid by eliding instead of omitting.
					const pointer = formatFunesPointer([item], options.sessionId, options.includeFunesHints);
					const reason = op.reason ?? "omitted";
					const stub = `[elided ${formatTokens(item.estimatedTokens)}: ${reason}${pointer}]`;
					const nextTokens = estimateStringTokens(stub);
					if (nextTokens < item.estimatedTokens) {
						decisions.set(idx, { kind: "replace", content: stub });
						stubTokens += nextTokens;
						appliedCount += 1;
					} else {
						stubTokens += item.estimatedTokens;
					}
				} else {
					decisions.set(idx, { kind: "omit" });
					appliedCount += 1;
				}
			}
			if (appliedCount > 0) {
				reportOps.push({
					op: "drop",
					range: formatRange(sorted[0], sorted[sorted.length - 1]),
					tokensSaved: Math.max(0, spanTokens - stubTokens),
					note: op.reason ?? "dropped",
				});
			}
			continue;
		}

		// Fold op: separate any tool results whose parent assistant is staying intact.
		const keptParentToolResults: number[] = [];
		const foldable: number[] = [];
		for (const idx of sorted) {
			const item = itemAt(idx);
			if (item.role === "toolResult" && !parentRemovedOrReplaced(item)) {
				keptParentToolResults.push(idx);
			} else {
				foldable.push(idx);
			}
		}

		let replacementTokens = 0;
		let appliedCount = 0;

		if (foldable.length === 0) {
			// Every item in the fold is a toolResult belonging to a kept assistant turn.
			for (const idx of keptParentToolResults) {
				const item = itemAt(idx);
				const pointer = formatFunesPointer([item], options.sessionId, options.includeFunesHints);
				const stub = `[elided ${formatTokens(item.estimatedTokens)}: ${op.summary}${pointer}]`;
				const nextTokens = estimateStringTokens(stub);
				if (nextTokens < item.estimatedTokens) {
					decisions.set(idx, { kind: "replace", content: stub });
					replacementTokens += nextTokens;
					appliedCount += 1;
				} else {
					replacementTokens += item.estimatedTokens;
				}
			}
		} else {
			for (const idx of keptParentToolResults) {
				const item = itemAt(idx);
				const pointer = formatFunesPointer([item], options.sessionId, options.includeFunesHints);
				const stub = `[elided ${formatTokens(item.estimatedTokens)}: folded into summary${pointer}]`;
				const nextTokens = estimateStringTokens(stub);
				if (nextTokens < item.estimatedTokens) {
					decisions.set(idx, { kind: "replace", content: stub });
					replacementTokens += nextTokens;
					appliedCount += 1;
				} else {
					replacementTokens += item.estimatedTokens;
				}
			}

			// Prefer a user anchor when the span contains one so folded user requests stay in user
			// voice and the start of the conversation never becomes an assistant entry.
			const foldableItems = foldable.map(itemAt);
			const firstUser = foldableItems.find((item) => item.role === "user");
			const lastAssistant = [...foldableItems].reverse().find((item) => item.role === "assistant");
			const anchor = firstUser || lastAssistant || foldableItems[0];

			const pointer = formatFunesPointer(foldableItems, options.sessionId, options.includeFunesHints);
			const countLabel = sorted.length === 1 ? "" : `${sorted.length} entries, `;
			const stub = `[folded (${countLabel}${formatTokens(spanTokens)}): ${op.summary}${pointer}]`;
			const stubTokens = estimateStringTokens(stub);

			if (foldable.length === 1 && keptParentToolResults.length === 0 && stubTokens >= spanTokens) {
				continue;
			}

			replacementTokens += stubTokens;
			appliedCount += foldable.length;

			for (const idx of foldable) {
				if (idx === anchor.index) {
					decisions.set(idx, { kind: "replace", content: stub });
				} else {
					decisions.set(idx, { kind: "omit" });
				}
			}
		}

		if (appliedCount > 0) {
			reportOps.push({
				op: "fold",
				range: formatRange(sorted[0], sorted[sorted.length - 1]),
				tokensSaved: Math.max(0, spanTokens - replacementTokens),
				note: op.summary,
			});
		}
	}

	// Resolve elide ops.
	for (const op of plan.ops) {
		if (op.op !== "elide") continue;
		if (decisions.has(op.target)) continue;

		const prepared = pendingElides.get(op.target);
		if (!prepared) continue;

		const item = itemAt(op.target);
		decisions.set(op.target, { kind: "replace", content: prepared.stub });
		for (const childIdx of item.childToolResultIndices) {
			decisions.set(childIdx, { kind: "omit" });
		}

		reportOps.push({
			op: "elide",
			range: formatRange(op.target, op.target),
			tokensSaved: Math.max(0, prepared.beforeTokens - prepared.stubTokens),
			note: op.summary,
		});
	}

	// Global transcript invariant: at least one visible entry must remain, and the first
	// remaining entry cannot be an assistant or toolResult message.
	const remaining = map.items.filter((item) => decisions.get(item.index)?.kind !== "omit");
	if (remaining.length === 0) {
		return {
			ok: false,
			error: "Plan would remove every message in context. Keep at least one message or use fold.",
		};
	}

	const firstRemaining = remaining[0];
	if (firstRemaining.role === "assistant" || firstRemaining.role === "toolResult") {
		const priorOmittedUser = map.items.find(
			(item) =>
				item.index < firstRemaining.index &&
				(item.role === "user" || item.role === "custom") &&
				decisions.get(item.index)?.kind === "omit",
		);
		if (priorOmittedUser) {
			const pointer = formatFunesPointer([priorOmittedUser], options.sessionId, options.includeFunesHints);
			decisions.set(priorOmittedUser.index, {
				kind: "replace",
				content: `[earlier prompt omitted${pointer}]`,
			});
		} else {
			return {
				ok: false,
				error: `Plan leaves #${firstRemaining.index} (${firstRemaining.role}) as the first message in context.`,
			};
		}
	}

	// Final protocol safety assertion: verify no orphaned tool calls or tool results remain.
	for (const item of map.items) {
		const decision = decisions.get(item.index);
		if (item.role === "toolResult" && item.parentAssistantIndex !== null) {
			const parentDecision = decisions.get(item.parentAssistantIndex);
			const childOmitted = decision?.kind === "omit";
			const parentRemoved = parentDecision !== undefined;
			if (childOmitted && !parentRemoved) {
				return {
					ok: false,
					error: `Internal safety check failed: toolResult #${item.index} omitted while parent #${item.parentAssistantIndex} kept.`,
				};
			}
			if (!childOmitted && parentRemoved) {
				return {
					ok: false,
					error: `Internal safety check failed: toolResult #${item.index} kept while parent #${item.parentAssistantIndex} modified.`,
				};
			}
		}
	}

	// Assemble ordered drafts and compute exact projected token delta.
	const drafts: ContextEditDraft[] = [];
	let tokensAfter = 0;
	for (const item of map.items) {
		const decision = decisions.get(item.index);
		if (!decision) {
			tokensAfter += item.estimatedTokens;
		} else if (decision.kind === "omit") {
			drafts.push({
				type: "context_edit",
				targetId: item.entryId,
				replacement: null,
			});
		} else {
			drafts.push({
				type: "context_edit",
				targetId: item.entryId,
				replacement: { content: decision.content },
			});
			tokensAfter += estimateStringTokens(decision.content);
		}
	}

	return {
		ok: true,
		value: {
			drafts,
			reportOps,
			tokensBefore: map.totalEstimatedTokens,
			tokensAfter,
			tokensSaved: Math.max(0, map.totalEstimatedTokens - tokensAfter),
		},
	};
}
