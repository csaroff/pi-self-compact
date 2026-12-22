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

  const ledger = extractLedger(entries, "/repo");
  assert.deepEqual(ledger.createdFiles, ["/repo/src/auth/refresh.test.ts"]);
  assert.deepEqual(ledger.modifiedFiles, ["/repo/src/auth/session.ts"]);
  assert.deepEqual(ledger.commits, [{ hash: "9ab12cd", subject: "fix: refresh token" }]);
  assert.deepEqual(ledger.userMessages, ["Fix the auth bug in session refresh"]);

  const formatted = formatLedger(ledger, "/repo");
  assert.match(formatted, /- Created: src\/auth\/refresh\.test\.ts/);
  assert.match(formatted, /- Modified: src\/auth\/session\.ts/);
  // Files that were only read say little about the work, so they are left out.
  assert.doesNotMatch(formatted, /token\.ts/);
  assert.match(formatted, /- `9ab12cd`: fix: refresh token/);
});

/** Give an entry a start time and an end time, in seconds. Pi records both for each message. */
function at(entry: SessionEntry, start: number, end = start): SessionEntry {
  const timed = structuredClone(entry) as any;
  timed.message.timestamp = start * 1000;
  timed.timestamp = new Date(end * 1000).toISOString();
  return timed;
}

test("ledger lists each changed file once, however its path was written", () => {
  const edit = (id: string, name: string, path: string) =>
    assistantEntry(id, [{ type: "toolCall", id, name, arguments: { path } }]);
  const entries: SessionEntry[] = [
    // Ledgers saved by earlier versions can hold the same file in both styles.
    {
      type: "compaction",
      id: "cmp",
      summary: "...",
      details: {
        version: 1,
        ledger: {
          createdFiles: ["/repo/src/flow.py"],
          modifiedFiles: ["/repo/src/flow.py", "src/flow.py", "src/crop.py"],
          readFiles: ["src/flow.py"],
          commits: [],
          userMessages: [],
        },
      },
    } as unknown as SessionEntry,
    edit("e1", "edit", "/repo/src/crop.py"),
    edit("e2", "edit", "./src/crop.py"),
    edit("e3", "write", "/tmp/sweep.py"),
  ];

  // A created file that was edited later is still listed only as created. Files
  // outside the working directory keep their full path. Shell edits can't be seen,
  // so the heading warns that the list may be incomplete.
  assert.equal(
    formatLedger(extractLedger(entries, "/repo"), "/repo"),
    [
      "## [Files And Changes] (may be incomplete, e.g. files edited via bash)",
      "- Created: src/flow.py, /tmp/sweep.py",
      "- Modified: src/crop.py",
    ].join("\n"),
  );
});

test("compact tail reads like a collapsed transcript: prose stays, tool calls become one line", () => {
  const entries: SessionEntry[] = [
    at(userEntry("e0", "Old request"), 0),
    at(assistantEntry("e1", [{ type: "text", text: "Want me to fix the auth bug?" }]), 1, 5),
    at(userEntry("e2", 'yes <skill name="slack">huge skill body</skill>'), 1000),
    at(
      assistantEntry("e3", [
        { type: "thinking", thinking: "private thinking" },
        { type: "text", text: "Updating auth first." },
        { type: "toolCall", id: "c1", name: "edit", arguments: { path: "src/auth.ts" } },
      ]),
      1000,
      1010,
    ),
    at(toolResultEntry("e4", "edit", "raw tool output"), 1011),
    at(
      assistantEntry("e5", [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "npm test" } }]),
      1011,
      1015,
    ),
    at(toolResultEntry("e6", "bash", "raw tool output"), 1072),
    at(
      assistantEntry("e7", [
        { type: "text", text: "Fixed, tests pass." },
        { type: "toolCall", id: "c3", name: "compact_context", arguments: { handoff: "..." } },
      ]),
      1072,
      1080,
    ),
  ];

  // "yes" means nothing without the question it answers, so the tail opens with the
  // assistant message before it. Speakers are labelled only when they change, and
  // time runs from the first request to the last result, not while waiting for the user.
  const tail = buildCompactTail(entries, 1);
  assert.equal(tail.keptTurns, 1);
  assert.equal(
    tail.text,
    [
      "## Recent Turns (last 1)",
      "[assistant]\nWant me to fix the auth bug?",
      "[user]\nyes [skill: slack]",
      "[assistant]\nUpdating auth first.",
      "▶ 2 tools · 1m 12s",
      "Fixed, tests pass.",
    ].join("\n\n"),
  );

  // Asking for more turns than exist keeps them all, without repeating the question.
  const both = buildCompactTail(entries, 4);
  assert.equal(both.keptTurns, 2);
  assert.equal(both.text.split("Want me to fix").length, 2);

  assert.deepEqual(buildCompactTail(entries, 0), { text: "", keptTurns: 0 });
});

test("tail keeps recent turns up to 32k characters by default, or the requested number up to 64k", () => {
  const turn = (name: string, chars: number): SessionEntry[] => [
    userEntry(`${name}-u`, `Request ${name}`),
    assistantEntry(`${name}-a`, [{ type: "text", text: `Reply ${name} ${"x".repeat(chars)}` }]),
  ];
  const kept = (turns: number | null, ...entries: SessionEntry[][]) => buildCompactTail(entries.flat(), turns).keptTurns;

  // Without a number, short turns are cheap to keep, so keep whatever fits in 32k.
  assert.equal(kept(null, turn("a", 1_000), turn("b", 1_000), turn("c", 1_000)), 3);
  assert.equal(kept(null, turn("a", 20_000), turn("b", 10_000), turn("c", 10_000)), 1);
  // Asking for a number allows more room, but never adds turns beyond it.
  assert.equal(kept(2, turn("a", 1_000), turn("b", 1_000), turn("c", 1_000)), 2);
  // Only the newest two fit: the reply that opens the tail counts toward the limit too.
  assert.equal(kept(4, turn("a", 20_000), turn("b", 20_000), turn("c", 20_000), turn("d", 20_000)), 2);
  // If not even one fits, the newest gets a 128k limit to itself.
  assert.equal(kept(4, turn("a", 1_000), turn("b", 100_000)), 1);
  assert.equal(kept(null, turn("a", 1_000), turn("b", 100_000)), 1);
  // Past 128k the tail is dropped, leaving the handoff to stand alone.
  assert.deepEqual(buildCompactTail(turn("a", 130_000)), { text: "", keptTurns: 0 });
});

test("a turn continues across an earlier compaction, so unattended work keeps its request", () => {
  const tail = buildCompactTail([
    userEntry("e0", "Keep going until you hit a real blocker"),
    assistantEntry("e1", [{ type: "text", text: "Step 1 done." }]),
    // The model compacted itself mid-turn, so no user message follows this.
    { type: "compaction", id: "cmp", summary: "..." } as unknown as SessionEntry,
    assistantEntry("e2", [{ type: "text", text: "Step 2 done." }]),
  ]);
  assert.match(tail.text, /real blocker[\s\S]*Step 1 done\.[\s\S]*Step 2 done\./);
});

test("tail keeps the start of a background job's output, not just its command", () => {
  // Subagents report back through these notices and lead with their conclusion, but
  // the command that launched them comes first and can be long.
  const entries = [
    userEntry("e0", "Ask a subagent whether trains work"),
    customEntry(
      "e1",
      "bash-background",
      `Background bg-1 exited with code 0 after 60s: pi -p "${"brief ".repeat(50)}"\n\n**Bottom line:** yes.\n\n${"detail ".repeat(500)}Caveat: one run.`,
    ),
    customEntry("e2", "bash-background", "Background bg-2 exited with code 0 after 1s: true\n\nok"),
  ];
  const tail = buildCompactTail(entries);
  assert.match(tail.text, /\[bash-background\]\nBackground bg-1 exited with code 0[^\n]*…\n\*\*Bottom line:\*\* yes\./);
  assert.ok(tail.text.length < 1_000);

  // The rest stays reachable: the reference in the tail works as a recall call.
  const refs = [...tail.text.matchAll(/recall expand:\[(\d+)\]/g)];
  assert.equal(refs.length, 1); // the short notice is complete, so it needs none
  assert.match(runRecall(entries, { expand: [Number(refs[0][1])] }), /Caveat: one run\./);
});

test("ledger finds quiet commits that are printed by git log", () => {
  const bash = (id: string, command: string, output: string): SessionEntry[] => {
    const result = toolResultEntry(id, "bash", output);
    return [
      assistantEntry(`${id}-call`, [{ type: "toolCall", id: `call-${id}`, name: "bash", arguments: { command } }]),
      result,
    ];
  };
  const ledger = extractLedger([
    // Quiet commits skip git's usual "[main b2793e9] subject" line. The log also
    // lists an older commit, which this command did not make.
    ...bash(
      "r1",
      'git commit -qm "feat: pipe the oil block" -m "Details" && git log --oneline -2',
      "b2793e9 feat: pipe the oil block\n8318e17 test: older commit",
    ),
    ...bash(
      "r2",
      "git commit -qF - <<'E' && git log --format='%H %s' -1\nfix: share chests\n\nWhy.\nE",
      "b53803c0123456789012345678901234567890ab fix: share chests",
    ),
    // Browsing history is not committing.
    ...bash("r3", "git log --oneline -1", "02ab0b9 feat: someone else's work"),
  ], "/repo");
  assert.deepEqual(ledger.commits, [
    { hash: "b2793e9", subject: "feat: pipe the oil block" },
    { hash: "b53803c", subject: "fix: share chests" },
  ]);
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
    { handoff: "## Goal\nShip pi-self-compact.\n\n## Next Steps\n1. Push repo.", keep_tail_turns: 2 },
    undefined,
    undefined,
    {},
  );
  assert.match(toolRes.content[0].text, /Compaction queued/);

  // agent_end triggers ctx.compact(), which invokes session_before_compact and then onComplete
  let committedCompaction: any = null;
  const fakeCtx = {
    cwd: "/repo",
    hasUI: false,
    sessionManager: {
      getBranch: () => branchEntries,
    },
    compact(opts: { onComplete?: () => void; onError?: (err: Error) => void }) {
      committedCompaction = beforeCompact({
        branchEntries,
        preparation: { tokensBefore: 95_000, fileOps: { read: new Set(), written: new Set(), edited: new Set() } },
      }, fakeCtx);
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
  assert.match(committedCompaction.compaction.summary, /## Recent Turns \(last 1\)/);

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
