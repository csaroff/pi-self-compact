import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { extractLedger, formatLedger, type SelfCompactDetails } from "./src/ledger.ts";
import { buildSystemPromptSection, NudgeTracker } from "./src/nudges.ts";
import { runRecall } from "./src/recall.ts";
import { buildCompactTail, DEFAULT_KEEP_TAIL_CHARS } from "./src/tail.ts";
import { capContextWindow } from "./src/window.ts";

interface PendingHandoff {
  handoff: string;
  keepTailChars: number;
  continueAfter: boolean;
}

const RECALL_TOOL_NAME = "recall";
const COMPACT_TOOL_NAME = "compact_context";

export default function selfCompactExtension(pi: ExtensionAPI): void {
  const nudges = new NudgeTracker();
  let pendingHandoff: PendingHandoff | null = null;
  let compacting = false;

  const applyWindowCap = (ctx: ExtensionContext): void => {
    // Pi's footer caches the window until the session gets a new entry. This one is
    // never rendered or sent to the model.
    if (capContextWindow(ctx.model) && ctx.mode === "tui") pi.appendEntry("self-compact-window-cap");
  };

  const syncRecallVisibility = (ctx: ExtensionContext): void => {
    const hasCompaction = ctx.sessionManager
      .getBranch()
      .some((entry) => entry.type === "compaction");
    const active = pi.getActiveTools();
    const isRecallActive = active.includes(RECALL_TOOL_NAME);

    if (hasCompaction && !isRecallActive) {
      pi.setActiveTools([...active, RECALL_TOOL_NAME]);
    } else if (!hasCompaction && isRecallActive) {
      pi.setActiveTools(active.filter((name) => name !== RECALL_TOOL_NAME));
    }
  };

  // Inject cache-stable compaction contract into the system prompt
  pi.on("before_agent_start", (event, ctx) => {
    applyWindowCap(ctx);
    event.systemPromptOptions.sections.self_compact = buildSystemPromptSection(
      ctx.model?.contextWindow,
    );
  });

  // Reset watermarks and sync lazy recall visibility on session lifecycle changes
  pi.on("session_start", (_event, ctx) => {
    applyWindowCap(ctx);
    nudges.reset();
    pendingHandoff = null;
    syncRecallVisibility(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    nudges.reset();
    pendingHandoff = null;
    syncRecallVisibility(ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    nudges.reset();
    syncRecallVisibility(ctx);
  });

  pi.on("model_select", (_event, ctx) => applyWindowCap(ctx));

  // One-shot steering nudges at 70% and 87% context usage
  pi.on("turn_end", (_event, ctx) => {
    applyWindowCap(ctx);
    if (pendingHandoff || compacting) return;
    const usage = ctx.getContextUsage();
    const nudge = nudges.check(usage?.percent);
    if (!nudge) return;

    pi.sendMessage(
      {
        customType: "self-compact-nudge",
        content: nudge,
        display: false,
      },
      { deliverAs: "steer" },
    );
  });

  // Model-callable self-compaction tool
  pi.registerTool({
    name: COMPACT_TOOL_NAME,
    label: "Compact Context",
    description:
      "Replace prior conversation history with your own structured handoff brief (no separate summarizer call). " +
      "Use proactively at major phase boundaries when earlier context is mostly stale, " +
      "or at a clean stopping point after receiving a 70% or 87% context nudge.",
    promptSnippet:
      "Self-compact context with a structured handoff brief at phase boundaries or after 70%/87% nudges.",
    parameters: Type.Object({
      handoff: Type.String({
        minLength: 1,
        description:
          "Self-contained markdown handoff written from live working memory. Include: " +
          "Goal, Active Constraints & Exact Values (rules, IDs, versions, scope), " +
          "Decisions & Supersessions (what replaced what and why), " +
          "Dead Ends / Failed Attempts, Current State, and Concrete Next Steps. " +
          "File lists, commits, user messages, and Recent Turns are appended automatically.",
      }),
      keep_tail_chars: Type.Optional(
        Type.Integer({
          minimum: 0,
          description:
            `Character budget for a compact verbatim tail appended after the handoff (default: ${DEFAULT_KEEP_TAIL_CHARS}). ` +
            "Retains the last N complete turns (user/assistant text + 1-line tool breadcrumbs with (#N) refs, no raw tool outputs or thinking) " +
            "that fit entirely within this budget. Set to 0 to drop the tail completely.",
        }),
      ),
      continue: Type.Optional(
        Type.Boolean({
          description:
            "If true (default), automatically resume work from Next Steps after compaction without waiting for user input. " +
            "Set to false if you are at a stopping point that needs user review or a decision.",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const handoff = params.handoff.trim();
      if (!handoff) {
        return {
          content: [{ type: "text", text: "Error: handoff brief cannot be empty." }],
          details: undefined,
        };
      }

      pendingHandoff = {
        handoff,
        keepTailChars: params.keep_tail_chars ?? DEFAULT_KEEP_TAIL_CHARS,
        continueAfter: params.continue ?? true,
      };

      return {
        content: [
          {
            type: "text",
            text: "Compaction queued. End your turn now without further tool calls; compaction will execute immediately.",
          },
        ],
        details: {
          keepTailChars: pendingHandoff.keepTailChars,
          continueAfter: pendingHandoff.continueAfter,
        },
      };
    },
  });

  // Lazy-exposed recall tool (inactive until the session has at least one compaction)
  pi.registerTool({
    name: RECALL_TOOL_NAME,
    label: "Recall Session History",
    defaultActive: false,
    description:
      "Search or expand earlier messages from this session that were dropped by compaction. " +
      "Only use when a needed detail is genuinely missing from your handoff brief and cannot be read directly from files on disk.\n\n" +
      "Pick one per call:\n" +
      "- query: keyword or regex search (5 results/page)\n" +
      "- range: [from, to] entry indices in order (20/page)\n" +
      "- expand: [N, ...] full text of specific #N entries from breadcrumbs (capped at 50 KB)",
    promptSnippet:
      "Recall compacted session entries by query, range:[from,to], or expand:[N] when missing from handoff and not on disk.",
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({
          description: "Keywords or regex to search across compacted session entries.",
        }),
      ),
      range: Type.Optional(
        Type.Array(Type.Integer({ minimum: 0 }), {
          minItems: 2,
          maxItems: 2,
          description: "[from, to] inclusive entry indices to list in order.",
        }),
      ),
      expand: Type.Optional(
        Type.Array(Type.Integer({ minimum: 0 }), {
          description: "List of #N entry indices to return full text for.",
        }),
      ),
      page: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "1-based page number for query or range results (default: 1).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const entries = ctx.sessionManager.getBranch();
      const text = runRecall(entries, {
        query: params.query,
        range: params.range,
        expand: params.expand,
        page: params.page,
      });
      return {
        content: [{ type: "text", text }],
        details: undefined,
      };
    },
  });

  // Execute queued self-compaction cleanly once the turn ends
  pi.on("agent_end", (_event, ctx) => {
    if (!pendingHandoff || compacting) return;
    const handoffToRun = pendingHandoff;
    compacting = true;

    ctx.compact({
      onComplete: () => {
        compacting = false;
        pendingHandoff = null;
        nudges.reset();
        syncRecallVisibility(ctx);

        if (handoffToRun.continueAfter) {
          pi.sendMessage(
            {
              customType: "self-compact-continue",
              content: "Context compacted. Continue from your handoff Next Steps.",
              display: false,
            },
            { triggerTurn: true },
          );
        }
      },
      onError: (error) => {
        compacting = false;
        pendingHandoff = null;
        if (ctx.hasUI) {
          ctx.ui.notify(`Self-compaction skipped: ${error.message}`, "warning");
        }
        if (handoffToRun.continueAfter && /Nothing to compact/i.test(error.message)) {
          pi.sendMessage(
            {
              customType: "self-compact-continue",
              content:
                "Compaction was skipped because the session is still small. Continue your work normally.",
              display: false,
            },
            { triggerTurn: true },
          );
        }
      },
    });
  });

  // Supply the model-authored handoff + deterministic VCC ledger + compact tail without an LLM call.
  // When pendingHandoff is null (manual /compact or overflow fallback), return undefined so Pi's
  // default summarizer handles it normally.
  pi.on("session_before_compact", (event) => {
    if (!pendingHandoff) return undefined;

    const { handoff, keepTailChars } = pendingHandoff;
    const ledger = extractLedger(event.branchEntries, event.preparation.fileOps);
    const ledgerText = formatLedger(ledger);
    const { text: tailText, keptTurns } = buildCompactTail(
      event.branchEntries,
      keepTailChars,
    );

    const summary = [handoff, ledgerText, tailText].filter(Boolean).join("\n\n");
    const details: SelfCompactDetails = {
      version: 1,
      ledger,
      keptTurns,
      keepTailChars,
    };

    return {
      compaction: {
        summary,
        firstKeptEntryId: "",
        tokensBefore: event.preparation.tokensBefore,
        details,
      },
    };
  });
}
