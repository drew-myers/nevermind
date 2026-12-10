# nevermind

<p align="center">
  <img src="assets/nevermind.webp" alt="A baby Terminator endoskeleton swimming underwater toward a dollar bill on a fishhook" width="420" />
</p>

A Pi extension that lets the active model selectively prune its own context window on demand via `/nevermind`.

Unlike standard prefix compaction (which summarizes everything before a cut point into prose), `/nevermind` lets the model keep active work verbatim while surgically dropping dead ends, folding completed sub-tasks, and eliding bulky tool outputs.

This is inspired by the model-led context management from [freehand](https://microsoft.github.io/FreeHand/). The model already has all its context and is well-qualified to decide what is important and what isn't. For now this is human initiated where you'd use compaction because it busts the cache and should be used sparingly. Works better with smarter models.

## How it works

1. You run `/nevermind` (or `/nevermind <prompt>`, e.g. `/nevermind keep schema work, drop CI debugging`).
2. In a small hidden sequence of turns, the model is given a map of the session history and asked to come up with a JSON excision plan with 4 options for each entry:
   - *(leave out)* — keep the entry in the session as-is.
   - `drop` — remove the entry completely.
   - `fold` — collapse a span of entries into a concise summary. The model itself writes the summary.
   - `elide` — replace a single heavy tool output with a compact takeaway stub.
3. At turn end, the extension validates tool-call/tool-result pairing and role order, commits native Pi `context_edit` entries for the chosen cuts, and omits the `/nevermind` prompt and response themselves. So, the model goes back to normal and forgets that it just edited its own session.
4. A compact TUI-only summary card shows what was cut and the estimated token savings. Raw session history and TUI scrollback remain intact, you can rewind back behind it. Shoutout Mario, I love pi's session model.

Dogfood: When [funes](https://github.com/drew-myers/funes) is active in the session, every `elide` and `fold` stub automatically includes a pointer to the funes long term memory.

## Commands

- `/nevermind [prompt]` — ask the model to prune the current context window.
- `/nevermind undo` — navigate back to the pre-excision tree leaf if no new messages have been added since. Handy if it goes sideways, though you can just rewind too.

## Quick start

```sh
nix develop
just check      # run unit tests
just smoke      # verify Pi loads the extension
just install    # symlink into ~/.pi/agent/extensions/nevermind
```

After `just install`, run `/reload` in Pi. Use `just uninstall` to remove the symlink.
