# nevermind

<p align="center">
  <img src="assets/nevermind.webp" alt="A baby Terminator endoskeleton swimming underwater toward a dollar bill on a fishhook" width="420" />
</p>

A Pi extension that lets the active model selectively prune its own context window on demand via `/nevermind`.

Unlike standard prefix compaction (which summarizes everything before a cut point into prose), `/nevermind` lets the model keep active work verbatim while surgically dropping dead ends, folding completed sub-tasks, and eliding bulky tool outputs.

## How it works

1. You run `/nevermind` (or `/nevermind <focus>`, e.g. `/nevermind keep schema work, drop CI debugging`).
2. The extension sends a hidden prompt (`display: false`) containing a compact numbered map (`#1..#N`) of visible context entries with estimated token sizes. Because no tools or system prompt sections change, the request hits the warm prompt cache on the existing conversation.
3. The model responds with a single JSON excision plan using three operations:
   - `drop` — omit a dead-end span completely.
   - `fold` — collapse a completed span into a concise summary.
   - `elide` — replace a single heavy tool output with a compact takeaway stub.
4. At turn end (`turn_end`), the extension validates tool-call/tool-result pairing and role order, commits native Pi `context_edit` entries for the chosen cuts, and omits the `/nevermind` prompt and response themselves so zero excision chatter remains in model context.
5. A compact TUI-only summary card shows what was cut and the estimated token savings. Raw session history and TUI scrollback remain intact.

When `funes_query` is active in the session, every `elide` and `fold` stub automatically includes the exact `funes` `read_session(...)` pointer (`from_seq..to_seq`) so excised details can be retrieved later.

## Commands

- `/nevermind [focus]` — ask the model to prune the current context window.
- `/nevermind undo` — navigate back to the pre-excision tree leaf if no new messages have been added since.

## Quick start

```sh
nix develop
just check      # run unit tests
just smoke      # verify Pi loads the extension
just install    # symlink into ~/.pi/agent/extensions/nevermind
```

After `just install`, run `/reload` in Pi. Use `just uninstall` to remove the symlink.
