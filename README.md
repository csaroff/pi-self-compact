# pi-self-compact

Model-authored self-compaction for [Pi](https://github.com/earendil-works/pi), combining:

1. **First-person handoff brief** — the active model writes its own structured handoff from live working memory via `compact_context` (zero extra summarizer LLM calls).
2. **Deterministic VCC ledger** — files created or modified with the file tools (including nested `codemode` ops, but not shell edits), recent git commits, and recent user messages extracted in code and merged across compactions.
3. **Compact recent tail** — keeps recent turns as a readable transcript: user and assistant prose, with each run of tool calls reduced to a line like `▶ 12 tools · 3m 5s`. It opens with the assistant message the user was replying to. By default it keeps as many turns as fit in 32k characters. Setting `keep_tail_turns` keeps up to that many, within 64k. If none fit, the newest is kept alone up to 128k, and otherwise there is no tail.
4. **One-shot context nudges** — cache-stable system prompt ceiling + invisible steering nudges at **70%** and **87%** usage. Pi's built-in `/compact` remains untouched as the manual and hard-ceiling fallback.
5. **Lazy `recall` tool** — hidden (`defaultActive: false`) on uncompacted sessions; activates automatically after the first compaction so the agent can `query`, `range`, or `expand` dropped `#N` entries when genuinely needed.

## Install

```bash
pi install git:github.com/csaroff/pi-self-compact
```

Or add the local path to `~/.pi/agent/settings.json` under `packages`:

```json
"/Users/<you>/code/personal/pi-self-compact"
```

## Tools

- **`compact_context({ handoff, keep_tail_turns?, continue? })`** — always active. Queues a zero-LLM-call compaction using the model's handoff + deterministic ledger + compact tail, then invisibly resumes (`continue: true` by default).
- **`recall({ query?, range?, expand?, page? })`** — activated lazily only after a session has been compacted at least once.

## Development

```bash
npm install
npm run check
```
