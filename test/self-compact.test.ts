import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import selfCompactExtension from "../index.ts";
import { extractLedger, formatLedger } from "../src/ledger.ts";
import { buildSystemPromptSection, NudgeTracker } from "../src/nudges.ts";
import { runRecall } from "../src/recall.ts";
import { buildCompactTail } from "../src/tail.ts";

function userEntry(id: string, text: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-20T00:00:00.000Z",
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: 1,
    },
  } as unknown as SessionEntry;
}

function assistantEntry(
  id: string,
  parts: Array<
    | { type: "text"; text: string }
    | { type: "thinking"; thinking: string }
    | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
  >,
): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-20T00:00:01.000Z",
    message: {
      role: "assistant",
      content: parts,
      timestamp: 2,
    },
  } as unknown as SessionEntry;
}

function toolResultEntry(id: string, toolName: string, text: string): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-20T00:00:02.000Z",
    message: {
      role: "toolResult",
      toolCallId: `call-${id}`,
      toolName,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 3,
    },
  } as unknown as SessionEntry;
}

function customEntry(id: string, customType: string, content: string): SessionEntry {
  return {
    type: "custom_message",
    id,
    parentId: null,
    timestamp: "2026-12-20T00:00:03.000Z",
    customType,
    content,
    display: false,
  } as unknown as SessionEntry;
}

test("deterministic ledger extracts files (including codemode), commits, and user messages cumulatively", () => {
  const entries: SessionEntry[] = [
    userEntry("e0", "Fix the auth bug in session refresh"),
    assistantEntry("e1", [
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "/repo/src/auth/session.ts" } },
      { type: "toolCall", id: "c2", name: "edit", arguments: { path: "/repo/src/auth/session.ts" } },
      { type: "toolCall", id: "c3", name: "write", arguments: { path: "/repo/src/auth/refresh.test.ts" } },
      {
        type: "toolCall",
        id: "c4",
        name: "codemode",
        arguments: {
          code: `// goal: inspect token helper\nawait tools.read({ path: "/repo/src/auth/token.ts" });`,
        },
      },
      { type: "toolCall", id: "c5", name: "bash", arguments: { command: "git commit -m 'fix: refresh token'" } },
    ]),
    toolResultEntry("e2", "bash", "[main 9ab12cd] fix: refresh token\n 2 files changed"),
    // Internal nudges should never show up in user messages
    customEntry("e3", "self-compact-nudge", "[Context ~70%] ..."),
  ];

  const ledger = extractLedger(entries);
  assert.deepEqual(ledger.createdFiles, ["/repo/src/auth/refresh.test.ts"]);
  assert.deepEqual(ledger.modifiedFiles, ["/repo/src/auth/session.ts"]);
  // session.ts was modified so it should not be duplicated in readFiles
  assert.deepEqual(ledger.readFiles, ["/repo/src/auth/token.ts"]);
  assert.deepEqual(ledger.commits, [{ hash: "9ab12cd", subject: "fix: refresh token" }]);
  assert.deepEqual(ledger.userMessages, ["Fix the auth bug in session refresh"]);

  const formatted = formatLedger(ledger);
  assert.match(formatted, /Root: `\/repo\/src\/auth\/`/);
  assert.match(formatted, /- Created: refresh\.test\.ts/);
  assert.match(formatted, /- Modified: session\.ts/);
  assert.match(formatted, /- Read: token\.ts/);
  assert.match(formatted, /- `9ab12cd`: fix: refresh token/);
});

test("compact tail keeps only complete turns within budget, strips thinking, collapses skills, and tags (#N) breadcrumbs", () => {
  const entries: SessionEntry[] = [
    userEntry("e0", "First old turn that should be dropped when budget is tight"),
    assistantEntry("e1", [
      { type: "thinking", thinking: "secret chain of thought that must be stripped" },
      { type: "text", text: "Handled first turn." },
    ]),
    userEntry(
      "e2",
      'Second turn with <skill name="slack">huge skill body</skill> attached',
    ),
    assistantEntry("e3", [
      { type: "thinking", thinking: "more private thinking" },
      { type: "text", text: "Updating auth and running tests." },
      { type: "toolCall", id: "c1", name: "edit", arguments: { path: "src/auth.ts" } },
      {
        type: "toolCall",
        id: "c2",
        name: "codemode",
        arguments: { code: "// goal: run targeted checks\nreturn 1;" },
      },
      // compact_context itself should not be echoed as a breadcrumb
      { type: "toolCall", id: "c3", name: "compact_context", arguments: { handoff: "..." } },
    ]),
    toolResultEntry("e4", "edit", "huge raw tool output omitted from tail"),
  ];

  // Budget large enough for turn 2, too small for both turns
  const tight = buildCompactTail(entries, 240);
  assert.equal(tight.keptTurns, 1);
  assert.match(tight.text, /last 1 complete turn/);
  assert.doesNotMatch(tight.text, /First old turn/);
  assert.doesNotMatch(tight.text, /private thinking/);
  assert.doesNotMatch(tight.text, /huge skill body/);
  assert.doesNotMatch(tight.text, /compact_context/);
  assert.match(tight.text, /\[skill: slack\]/);
  assert.match(tight.text, /\* edit "src\/auth\.ts" \(#3\)/);
  assert.match(tight.text, /\* codemode "goal: run targeted checks" \(#3\)/);

  // keepTailChars = 0 drops the tail cleanly
  const dropped = buildCompactTail(entries, 0);
  assert.equal(dropped.keptTurns, 0);
  assert.equal(dropped.text, "");
});

test("recall supports query search, range listing, and exact #N expansion", () => {
  const entries: SessionEntry[] = [
    userEntry("e0", "Use port 8443 for the local proxy"),
    assistantEntry("e1", [{ type: "text", text: "Configured proxy on port 8443." }]),
    toolResultEntry("e2", "bash", "ERROR: EADDRINUSE 127.0.0.1:8443"),
  ];

  const queryRes = runRecall(entries, { query: "EADDRINUSE" });
  assert.match(queryRes, /#2 \[toolResult:bash\]/);
  assert.match(queryRes, /EADDRINUSE/);

  const rangeRes = runRecall(entries, { range: [0, 2] });
  assert.match(rangeRes, /#0 \[user\] Use port 8443/);
  assert.match(rangeRes, /#1 \[assistant\] Configured proxy/);

  const expandRes = runRecall(entries, { expand: [2] });
  assert.match(expandRes, /=== #2 \[toolResult:bash\] ===/);
  assert.match(expandRes, /127\.0\.0\.1:8443/);
});

test("nudge tracker fires one-shot at 70% and 87%, resets on compaction, and system prompt stays static", () => {
  const tracker = new NudgeTracker();
  assert.equal(tracker.check(50), null);
  assert.match(tracker.check(70) ?? "", /~70%/);
  assert.equal(tracker.check(75), null); // one-shot
  assert.match(tracker.check(88) ?? "", /~88%/);
  assert.equal(tracker.check(92), null); // one-shot

  tracker.reset();
  assert.match(tracker.check(71) ?? "", /~71%/);

  const prompt = buildSystemPromptSection(272_000);
  assert.match(prompt, /~272k tokens/);
  assert.match(prompt, /You should call `compact_context` even before a nudge/);
});

test("end-to-end extension flow: compact_context -> agent_end -> session_before_compact -> auto-continue + lazy recall activation", async () => {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const sentMessages: any[] = [];
  let activeTools = ["read", "bash", "compact_context"];

  const fakePi = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => {
      activeTools = [...next];
    },
    sendMessage(msg: any, opts: any) {
      sentMessages.push({ msg, opts });
    },
  };

  selfCompactExtension(fakePi as any);

  // Recall must start inactive (defaultActive: false)
  assert.equal(tools.get("recall").defaultActive, false);
  assert.equal(activeTools.includes("recall"), false);

  const branchEntries: SessionEntry[] = [
    userEntry("e0", "Implement self-compaction"),
    assistantEntry("e1", [
      { type: "text", text: "Done implementing core modules." },
      { type: "toolCall", id: "c1", name: "write", arguments: { path: "src/ledger.ts" } },
    ]),
  ];

  // Manual /compact without compact_context queued must defer to Pi's default summarizer
  const beforeCompact = handlers.get("session_before_compact")![0];
  const fallbackResult = beforeCompact({
    branchEntries,
    preparation: { tokensBefore: 50_000, fileOps: { read: new Set(), written: new Set(), edited: new Set() } },
  });
  assert.equal(fallbackResult, undefined);

  // Model calls compact_context
  const compactTool = tools.get("compact_context");
  const toolRes = await compactTool.execute(
    "tc-1",
    { handoff: "## Goal\nShip pi-self-compact.\n\n## Next Steps\n1. Push repo.", keep_tail_chars: 10_000 },
    undefined,
    undefined,
    {},
  );
  assert.match(toolRes.content[0].text, /Compaction queued/);

  // agent_end triggers ctx.compact(), which invokes session_before_compact and then onComplete
  let committedCompaction: any = null;
  const fakeCtx = {
    hasUI: false,
    sessionManager: {
      getBranch: () => branchEntries,
    },
    compact(opts: { onComplete?: () => void; onError?: (err: Error) => void }) {
      committedCompaction = beforeCompact({
        branchEntries,
        preparation: { tokensBefore: 95_000, fileOps: { read: new Set(), written: new Set(), edited: new Set() } },
      });
      // Simulate Pi appending the compaction entry to the branch
      branchEntries.push({
        type: "compaction",
        id: "cmp-1",
        parentId: "e1",
        timestamp: "2026-12-20T00:00:10.000Z",
        summary: committedCompaction.compaction.summary,
        firstKeptEntryId: committedCompaction.compaction.firstKeptEntryId,
        tokensBefore: 95_000,
        details: committedCompaction.compaction.details,
      } as unknown as SessionEntry);
      opts.onComplete?.();
    },
  };

  handlers.get("agent_end")![0]({}, fakeCtx);

  assert.ok(committedCompaction?.compaction);
  assert.equal(committedCompaction.compaction.firstKeptEntryId, "");
  assert.match(committedCompaction.compaction.summary, /Ship pi-self-compact/);
  assert.match(committedCompaction.compaction.summary, /## \[Files And Changes\]/);
  assert.match(committedCompaction.compaction.summary, /## Recent Turns \(last 1 complete turn\)/);

  // Lazy recall is now activated after the first compaction
  assert.equal(activeTools.includes("recall"), true);

  // Invisible auto-continue message was queued
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].msg.customType, "self-compact-continue");
  assert.equal(sentMessages[0].msg.display, false);
  assert.equal(sentMessages[0].opts.triggerTurn, true);
});

test("registered tool schemas conform to JSON Schema draft 2020-12 (Anthropic Claude API)", () => {
  // After compact_context runs, recall is lazily activated and sent to the model.
  // Claude rejects draft-07 tuple syntax (array-valued `items` + `additionalItems`)
  // with HTTP 400 ("JSON schema is invalid. It must match JSON Schema draft 2020-12").
  const tools = new Map<string, any>();
  const fakePi = {
    on() {},
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    getActiveTools: () => [],
    setActiveTools() {},
    sendMessage() {},
  };

  selfCompactExtension(fakePi as any);

  const assertDraft202012 = (node: unknown, path: string): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((child, i) => assertDraft202012(child, `${path}[${i}]`));
      return;
    }
    const obj = node as Record<string, unknown>;
    assert.equal(
      Array.isArray(obj.items),
      false,
      `${path}.items must be a schema object (not a draft-07 tuple array)`,
    );
    assert.equal(
      "additionalItems" in obj,
      false,
      `${path}.additionalItems was removed in JSON Schema draft 2020-12`,
    );
    for (const [key, value] of Object.entries(obj)) {
      assertDraft202012(value, `${path}.${key}`);
    }
  };

  for (const [name, tool] of tools) {
    assertDraft202012(tool.parameters, `${name}.parameters`);
  }

  // recall.range must still express a 2-element integer range [from, to]
  const rangeSchema = tools.get("recall").parameters.properties.range;
  assert.equal(rangeSchema.type, "array");
  assert.equal(rangeSchema.minItems, 2);
  assert.equal(rangeSchema.maxItems, 2);
  assert.deepEqual(rangeSchema.items, { type: "integer", minimum: 0 });
});

test("models above 500k are treated as 500k models, so it compacts around 350k-435k", () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const sent: string[] = [];
  selfCompactExtension({
    on: (event: string, fn: (...args: any[]) => any) => handlers.set(event, fn),
    registerTool() {},
    getActiveTools: () => [],
    setActiveTools() {},
    sendMessage: (msg: any) => sent.push(msg.content),
  } as any);

  // Pi derives the footer, usage percentage, and auto-compaction threshold from
  // the live model, so the fake context computes usage from it the same way.
  let tokens = 0;
  const ctx = {
    model: { contextWindow: 1_000_000 },
    sessionManager: { getBranch: () => [] },
    getContextUsage: () => ({
      tokens,
      contextWindow: ctx.model.contextWindow,
      percent: (tokens / ctx.model.contextWindow) * 100,
    }),
  };
  const useTokens = (count: number) => {
    tokens = count;
    handlers.get("turn_end")!({}, ctx);
  };

  // Resuming a session does not fire model_select, so the cap must already apply here.
  handlers.get("session_start")!({}, ctx);
  assert.equal(ctx.model.contextWindow, 500_000);

  useTokens(340_000);
  assert.equal(sent.length, 0);
  useTokens(350_000);
  assert.match(sent[0] ?? "", /~70%/);
  useTokens(435_000);
  assert.match(sent[1] ?? "", /~87%/);

  // Switching models mid-session caps the new one too.
  ctx.model = { contextWindow: 1_048_576 };
  handlers.get("model_select")!({}, ctx);
  assert.equal(ctx.model.contextWindow, 500_000);

  // A catalog refresh can swap in an uncapped copy without any event. The next
  // prompt restores the cap before telling the model what its window is.
  ctx.model = { contextWindow: 1_000_000 };
  const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
  handlers.get("before_agent_start")!(event, ctx);
  assert.match(event.systemPromptOptions.sections.self_compact ?? "", /~500k tokens/);

  // The cap is about where compaction is useful, so it also covers windows between 500k and 1M.
  ctx.model = { contextWindow: 922_000 };
  handlers.get("model_select")!({}, ctx);
  assert.equal(ctx.model.contextWindow, 500_000);

  // Smaller models keep their real limit.
  ctx.model = { contextWindow: 200_000 };
  handlers.get("model_select")!({}, ctx);
  assert.equal(ctx.model.contextWindow, 200_000);
});

test("capping the window refreshes the footer, which caches usage until the session gets a new entry", () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  let entryCount = 0;
  selfCompactExtension({
    on: (event: string, fn: (...args: any[]) => any) => handlers.set(event, fn),
    registerTool() {},
    getActiveTools: () => [],
    setActiveTools() {},
    appendEntry: () => entryCount++,
  } as any);

  const ctx = {
    mode: "tui",
    model: { contextWindow: 1_000_000 },
    sessionManager: { getBranch: () => [] },
  };

  // Pi draws the footer before session_start. Like Pi's, this one only recomputes
  // when the entry count or the model object changes, not when its window does.
  let cached: { entryCount: number; model: object; window: number } | undefined;
  const footerWindow = () => {
    if (cached?.entryCount !== entryCount || cached.model !== ctx.model) {
      cached = { entryCount, model: ctx.model, window: ctx.model.contextWindow };
    }
    return cached.window;
  };
  assert.equal(footerWindow(), 1_000_000);

  handlers.get("session_start")!({}, ctx);
  assert.equal(footerWindow(), 500_000);

  // Entries are saved with the session, so add one only when the cap changes something.
  handlers.get("model_select")!({}, ctx);
  assert.equal(entryCount, 1);

  // Without a footer there is nothing to refresh.
  handlers.get("session_start")!({}, { ...ctx, mode: "rpc", model: { contextWindow: 1_000_000 } });
  assert.equal(entryCount, 1);
});
