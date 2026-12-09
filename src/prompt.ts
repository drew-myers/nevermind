import { type ContextMap, renderContextMap } from "./context-map.ts";

export function buildNevermindPrompt(
	map: ContextMap,
	options: { hint: string; includeFunesHints: boolean },
): string {
	const parts: string[] = [
		"The user invoked /nevermind to trim this conversation's context window before continuing.",
		"This prompt and your response will be removed from context automatically once applied.",
	];

	if (options.includeFunesHints) {
		parts.push(
			"Text messages and non-funes tool calls/results are archived in funes (images and funes tool calls are not); fold/elide stubs automatically include a funes SQL query pointer when archived content is covered.",
		);
	}

	if (options.hint.trim().length > 0) {
		parts.push("", `User focus: ${options.hint.trim()}`);
	}

	parts.push(
		"",
		renderContextMap(map),
		"",
		"Choose which entries to remove or shrink so the remaining context is lean and focused on continuing our work. Leave everything still actively needed out of `ops` so it stays verbatim.",
		"",
		"Prioritize high-token noise first: stale file reads, large command/test logs, abandoned debugging detours, and already-completed sub-tasks. Ignore small entries that won't save meaningful tokens.",
		"",
		"Allowed operations:",
		'- `{"op": "drop", "from": 4, "to": 9, "reason": "short label"}` — omit a dead-end span completely.',
		'- `{"op": "fold", "from": 10, "to": 16, "summary": "concise 1-3 sentence outcome"}` — replace a completed span with a compact summary (keep concrete file paths, decisions, and unresolved errors).',
		'- `{"op": "elide", "target": 6, "summary": "1-sentence takeaway"}` — replace one bulky entry with a short stub while keeping surrounding context.',
		"",
		"Rules:",
		"- Do not call any tools.",
		'- Output ONLY a single JSON object of the form `{"ops": [...]}` (use `{"ops": []}` if nothing should be cut).',
		"- Indices must match `#1..#N` from the map above and must not overlap.",
		"- Keep the latest user request, active constraints, and unfinished work verbatim unless the user focus explicitly asks otherwise.",
		"- Do not target `[pinned]` entries.",
		"- Entries marked `[edited]` were already shrunk in an earlier `/nevermind` run — skip them unless folding them into a broader span.",
		"- Dropping, folding, or eliding an assistant turn automatically removes its paired child tool results (`↳`).",
		"- Keep at least one message in context.",
	);

	return parts.join("\n");
}

export function buildRetryPrompt(error: string, previousResponse?: string): string {
	const lines = [`Your previous /nevermind JSON plan could not be applied: ${error}`];
	const trimmedPrev = previousResponse?.trim();
	if (trimmedPrev) {
		const snippet = trimmedPrev.length > 2000 ? `${trimmedPrev.slice(0, 2000)}…` : trimmedPrev;
		lines.push("", "Your previous response was:", snippet);
	}
	lines.push("", 'Respond with ONLY a corrected JSON object of the form `{"ops": [...]}` and do not call any tools.');
	return lines.join("\n");
}
