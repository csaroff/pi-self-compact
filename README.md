# pi-self-compact

Model-authored self-compaction for [Pi](https://github.com/earendil-works/pi), combining:

1. **First-person handoff brief** — the active model writes its own structured handoff from live working memory via `compact_context` (zero extra summarizer LLM calls).
2. **Deterministic VCC ledger** — files (`created` / `modified` / `read`, including nested `codemode` ops), recent git commits, and recent user messages extracted in code and merged across compactions.
3. **Compact recent tail** — retains the last *N* complete turns fitting within `keep_tail_chars` (default `32000`), preserving user/assistant prose while collapsing skills, stripping thinking, and replacing tool outputs with 1-line `(#N)` breadcrumbs.
4. **One-shot context nudges** — cache-stable system prompt ceiling + invisible steering nudges at **70%** and **87%** usage. Pi's built-in `/compact` remains untouched as the manual and hard-ceiling fallback.
5. **500k cap for 1M models** — models with a window of 1M or more are treated as 500k, so nudges arrive at about 350k and 435k and Pi's automatic compaction starts near 484k. Smaller models keep their real window.
6. **Lazy `recall` tool** — hidden (`defaultActive: false`) on uncompacted sessions; activates automatically after the first compaction so the agent can `query`, `range`, or `expand` dropped `#N` entries when genuinely needed.

## Install

```bash
pi install git:github.com/csaroff/pi-self-compact
```

Or add the local path to `~/.pi/agent/settings.json` under `packages`:

```json
"/Users/<you>/code/personal/pi-self-compact"
```

## Tools

- **`compact_context({ handoff, keep_tail_chars?, continue? })`** — always active. Queues a zero-LLM-call compaction using the model's handoff + deterministic ledger + compact tail, then invisibly resumes (`continue: true` by default).
- **`recall({ query?, range?, expand?, page? })`** — activated lazily only after a session has been compacted at least once.

## Development

```bash
npm install
npm run check
```
