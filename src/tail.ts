import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractTextContent } from "./ledger.ts";
import { INTERNAL_CUSTOM_TYPES } from "./nudges.ts";

export const DEFAULT_KEEP_TAIL_CHARS = 32_000;

const SKILL_TAG_RE = /<skill\b[^>]*name=["']([^"']+)["'][^>]*>[\s\S]*?<\/skill>/g;
const XML_NOISE_RE = /<(system-reminder|ide_opened_file|command-message|context-window-usage)[^>]*>[\s\S]*?<\/\1>/g;
const MAX_BREADCRUMB_ARG = 140;

function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return oneLine.slice(0, max - 1) + "…";
}

function collapseSkillBlocks(text: string): string {
  return text
    .replace(SKILL_TAG_RE, (_m, name: string) => `[skill: ${name}]`)
    .replace(XML_NOISE_RE, "")
    .trim();
}

function formatToolBreadcrumb(
  name: string,
  args: Record<string, unknown> | undefined,
  entryIndex: number,
): string {
  const ref = `(#${entryIndex})`;
  if (!args) return `* ${name} ${ref}`;

  if (name === "read" || name === "edit" || name === "write") {
    const path = typeof args.path === "string" ? args.path : "";
    const isSkill = /\/SKILL\.md$/i.test(path);
    const label = isSkill ? `[skill] ${path}` : path;
    return `* ${name} "${clip(label, MAX_BREADCRUMB_ARG)}" ${ref}`;
  }

  if (name === "bash") {
    const cmd = typeof args.command === "string" ? args.command : "";
    return `* bash "${clip(cmd, MAX_BREADCRUMB_ARG)}" ${ref}`;
  }

  if (name === "codemode") {
    const code = typeof args.code === "string" ? args.code : "";
    const goalMatch = code.match(/^\s*\/\/\s*goal:\s*(.+)$/m);
    const summary = goalMatch ? `goal: ${goalMatch[1]}` : code;
    return `* codemode "${clip(summary, MAX_BREADCRUMB_ARG)}" ${ref}`;
  }

  // Generic concise summary of first string arg
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string" && v.trim()) {
      return `* ${name} ${k}="${clip(v, MAX_BREADCRUMB_ARG)}" ${ref}`;
    }
  }
  return `* ${name} ${ref}`;
}

interface RenderedTurn {
  text: string;
}

/**
 * Render the last N complete turns that fit entirely within `keepTailChars`.
 * Each turn preserves user/assistant prose (thinking stripped, skill tags collapsed)
 * and replaces tool calls/results with 1-line `(#N)` breadcrumbs.
 */
export function buildCompactTail(
  entries: SessionEntry[],
  keepTailChars: number = DEFAULT_KEEP_TAIL_CHARS,
): { text: string; keptTurns: number } {
  if (keepTailChars <= 0 || entries.length === 0) {
    return { text: "", keptTurns: 0 };
  }

  // Only include entries after the last compaction
  let startIdx = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].type === "compaction") {
      startIdx = i + 1;
      break;
    }
  }

  // Group into complete turns anchored at each user message
  const turns: RenderedTurn[] = [];
  let currentLines: string[] = [];

  const flushTurn = () => {
    if (currentLines.length > 0) {
      turns.push({ text: currentLines.join("\n") });
      currentLines = [];
    }
  };

  for (let i = startIdx; i < entries.length; i++) {
    const entry = entries[i];

    if (entry.type === "custom_message") {
      if (INTERNAL_CUSTOM_TYPES.has(entry.customType)) continue;
      const content = collapseSkillBlocks(extractTextContent(entry.content));
      if (content) {
        currentLines.push(`[ext:${entry.customType}] (#${i})\n${clip(content, 400)}`);
      }
      continue;
    }

    if (entry.type !== "message") continue;
    const msg = entry.message;

    if (msg.role === "user") {
      flushTurn();
      const text = collapseSkillBlocks(extractTextContent(msg.content));
      if (text) {
        currentLines.push(`[user] (#${i})\n${text}`);
      }
      continue;
    }

    if (msg.role === "bashExecution") {
      const cmd = (msg as { command?: string }).command ?? "";
      currentLines.push(`* !bash "${clip(cmd, MAX_BREADCRUMB_ARG)}" (#${i})`);
      continue;
    }

    if (msg.role === "assistant") {
      const proseParts: string[] = [];
      const breadcrumbs: string[] = [];

      if (typeof msg.content === "string") {
        const cleaned = collapseSkillBlocks(msg.content);
        if (cleaned) proseParts.push(cleaned);
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!part || typeof part !== "object") continue;
          if (part.type === "text" && typeof (part as { text?: unknown }).text === "string") {
            const cleaned = collapseSkillBlocks((part as { text: string }).text);
            if (cleaned) proseParts.push(cleaned);
          } else if (part.type === "toolCall") {
            const name = (part as { name?: string }).name ?? "tool";
            // Don't echo the compact_context call itself in the tail
            if (name === "compact_context") continue;
            const args = (part as { arguments?: Record<string, unknown> }).arguments;
            breadcrumbs.push(formatToolBreadcrumb(name, args, i));
          }
          // Thinking blocks are intentionally omitted
        }
      }

      if (proseParts.length > 0 || breadcrumbs.length > 0) {
        const block = ["[assistant]", ...proseParts, ...breadcrumbs].join("\n");
        currentLines.push(block);
      }
      continue;
    }

    // toolResult bodies are omitted from the compact tail; full output stays in JSONL for recall
  }

  flushTurn();

  if (turns.length === 0) {
    return { text: "", keptTurns: 0 };
  }

  // Walk backwards keeping as many complete turns as fit within keepTailChars
  const kept: RenderedTurn[] = [];
  let usedChars = 0;
  const separatorLen = 2; // "\n\n"

  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const added = turn.text.length + (kept.length > 0 ? separatorLen : 0);
    if (usedChars + added > keepTailChars) {
      break;
    }
    kept.push(turn);
    usedChars += added;
  }

  if (kept.length === 0) {
    return { text: "", keptTurns: 0 };
  }

  kept.reverse();
  const header = `## Recent Turns (last ${kept.length} complete ${kept.length === 1 ? "turn" : "turns"})`;
  return {
    text: `${header}\n\n${kept.map((t) => t.text).join("\n\n")}`,
    keptTurns: kept.length,
  };
}
