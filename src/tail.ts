import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractTextContent } from "./ledger.ts";
import { INTERNAL_CUSTOM_TYPES } from "./nudges.ts";

export const DEFAULT_KEEP_TAIL_TURNS = 1;

const MAX_TAIL_CHARS = 64_000;
const MAX_LAST_TURN_CHARS = 128_000;
const MAX_EXTENSION_CHARS = 100;

const SKILL_TAG_RE = /<skill\b[^>]*name=["']([^"']+)["'][^>]*>[\s\S]*?<\/skill>/g;
const XML_NOISE_RE = /<(system-reminder|ide_opened_file|command-message|context-window-usage)[^>]*>[\s\S]*?<\/\1>/g;

interface Block {
  speaker: string;
  text: string;
  isActivity?: boolean;
}

function cleanText(content: unknown): string {
  return extractTextContent(content)
    .replace(SKILL_TAG_RE, (_m, name: string) => `[skill: ${name}]`)
    .replace(XML_NOISE_RE, "")
    .trim();
}

function clipStart(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Render the conversation as prose, with each run of tool calls reduced to one line. */
function renderBlocks(entries: SessionEntry[]): Block[] {
  const blocks: Block[] = [];
  let activity: { tools: number; startedAt: number; endedAt: number } | undefined;

  const flushActivity = () => {
    if (!activity) return;
    const { tools, startedAt, endedAt } = activity;
    const text = `▶ ${tools} ${tools === 1 ? "tool" : "tools"} · ${formatDuration(endedAt - startedAt)}`;
    blocks.push({ speaker: "assistant", text, isActivity: true });
    activity = undefined;
  };
  const push = (speaker: string, text: string) => {
    flushActivity();
    blocks.push({ speaker, text });
  };

  entries.forEach((entry) => {
    if (entry.type === "custom_message") {
      if (INTERNAL_CUSTOM_TYPES.has(entry.customType)) return;
      const text = cleanText(entry.content);
      if (text) push(entry.customType, clipStart(text, MAX_EXTENSION_CHARS));
      return;
    }
    if (entry.type !== "message") return;

    const msg = entry.message;
    if (msg.role === "user" || msg.role === "assistant") {
      const text = cleanText(msg.content);
      if (text) push(msg.role, text);
    }
    if (msg.role === "bashExecution") {
      push("user ran", clipStart(msg.command, MAX_EXTENSION_CHARS));
    }
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const tools = msg.content.filter((part) => part.type === "toolCall" && part.name !== "compact_context").length;
      if (tools > 0) {
        // A message's own timestamp is when it was requested; the entry's is when it finished.
        activity ??= { tools: 0, startedAt: msg.timestamp, endedAt: msg.timestamp };
        activity.tools += tools;
        activity.endedAt = Date.parse(entry.timestamp);
      }
    }
    if (msg.role === "toolResult" && msg.toolName !== "compact_context" && activity) {
      activity.endedAt = Date.parse(entry.timestamp);
    }
  });
  flushActivity();
  return blocks;
}

/** Join blocks, labelling the speaker only when it changes. */
function format(blocks: Block[], keptTurns: number): string {
  const parts = [`## Recent Turns (last ${keptTurns})`];
  let speaker = "";
  for (const block of blocks) {
    parts.push(block.speaker === speaker ? block.text : `[${block.speaker}]\n${block.text}`);
    speaker = block.speaker;
  }
  return parts.join("\n\n");
}

/**
 * Render up to `keepTurns` recent turns, as many as fit in MAX_TAIL_CHARS. If none fit,
 * try the newest alone with a larger limit, then give up. A turn runs from one user
 * message to the next, even across earlier compactions. The tail opens with the
 * assistant message the user was replying to.
 */
export function buildCompactTail(
  entries: SessionEntry[],
  keepTurns: number = DEFAULT_KEEP_TAIL_TURNS,
): { text: string; keptTurns: number } {
  const blocks = renderBlocks(entries);
  const starts = blocks.flatMap((block, i) => (block.speaker === "user" ? [i] : [])).reverse();
  if (starts.length === 0 && blocks.length > 0) starts.push(0);

  const render = (turns: number): string => {
    const start = starts[turns - 1];
    const repliedTo = blocks.slice(0, start).findLast((block) => block.speaker === "assistant" && !block.isActivity);
    return format([...(repliedTo ? [repliedTo] : []), ...blocks.slice(start)], turns);
  };

  for (let turns = Math.min(keepTurns, starts.length); turns > 0; turns--) {
    const text = render(turns);
    if (text.length <= (turns === 1 ? MAX_LAST_TURN_CHARS : MAX_TAIL_CHARS)) return { text, keptTurns: turns };
  }
  return { text: "", keptTurns: 0 };
}
