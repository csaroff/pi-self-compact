import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractTextContent } from "./ledger.ts";
import { INTERNAL_CUSTOM_TYPES } from "./nudges.ts";

export const DEFAULT_KEEP_TAIL_CHARS = 32_000;

/** The newest turn may exceed the budget by this factor before its middle is cut. */
const NEWEST_TURN_FACTOR = 4;
const MAX_EXTENSION_CHARS = 200;
const SEPARATOR = "\n\n";

const SKILL_TAG_RE = /<skill\b[^>]*name=["']([^"']+)["'][^>]*>[\s\S]*?<\/skill>/g;
const XML_NOISE_RE = /<(system-reminder|ide_opened_file|command-message|context-window-usage)[^>]*>[\s\S]*?<\/\1>/g;

interface Block {
  kind: "user" | "assistant" | "activity" | "other";
  text: string;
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

function clipEnd(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(text.length - max + 1)}`;
}

/** Render the conversation as prose, with each run of tool calls reduced to one line. */
function renderBlocks(entries: SessionEntry[]): Block[] {
  const blocks: Block[] = [];
  let activity: { tools: number; from: number; to: number } | undefined;

  const flushActivity = () => {
    if (!activity) return;
    const { tools, from, to } = activity;
    const range = from === to ? `#${from}` : `#${from}-#${to}`;
    blocks.push({ kind: "activity", text: `▶ ${tools} ${tools === 1 ? "tool" : "tools"} (${range})` });
    activity = undefined;
  };
  const push = (kind: Block["kind"], text: string) => {
    flushActivity();
    blocks.push({ kind, text });
  };

  entries.forEach((entry, i) => {
    if (entry.type === "custom_message") {
      if (INTERNAL_CUSTOM_TYPES.has(entry.customType)) return;
      const text = cleanText(entry.content);
      if (text) push("other", `[ext:${entry.customType}] (#${i})\n${clipStart(text, MAX_EXTENSION_CHARS)}`);
      return;
    }
    if (entry.type !== "message") return;

    const msg = entry.message;
    if (msg.role === "user" || msg.role === "assistant") {
      const text = cleanText(msg.content);
      if (text) push(msg.role, `[${msg.role}] (#${i})\n${text}`);
    }
    if (msg.role === "bashExecution") {
      push("other", `[user ran] (#${i})\n${clipStart(msg.command, MAX_EXTENSION_CHARS)}`);
    }
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const tools = msg.content.filter((part) => part.type === "toolCall" && part.name !== "compact_context").length;
      if (tools > 0) {
        activity ??= { tools: 0, from: i, to: i };
        activity.tools += tools;
        activity.to = i;
      }
    }
    if (msg.role === "toolResult" && activity) activity.to = i;
  });
  flushActivity();
  return blocks;
}

function join(blocks: Block[]): string {
  return blocks.map((block) => block.text).join(SEPARATOR);
}

/** Keep how an oversized turn started and its newest messages, dropping the middle. */
function cutMiddle(turn: Block[], maxChars: number): string {
  const requestIdx = turn.findIndex((block) => block.kind === "user");
  const opening = turn
    .slice(0, requestIdx + 1)
    .map((block) => ({ ...block, text: clipEnd(block.text, Math.floor(maxChars / 4)) }));
  const rest = turn.slice(requestIdx + 1);
  const marker: Block = { kind: "other", text: "[… earlier messages omitted …]" };

  let remaining = maxChars - join([...opening, marker]).length;
  const newest: Block[] = [];
  for (const block of rest.toReversed()) {
    const size = block.text.length + SEPARATOR.length;
    if (size > remaining) {
      if (!newest.some((kept) => kept.kind === "assistant") && remaining > SEPARATOR.length + 1) {
        newest.unshift({ ...block, text: clipEnd(block.text, remaining - SEPARATOR.length) });
      }
      break;
    }
    newest.unshift(block);
    remaining -= size;
  }
  return join([...opening, marker, ...newest]);
}

/**
 * Render the most recent turns that fit in `keepTailChars`. A turn runs from one user
 * message to the next, even across earlier compactions. The tail opens with the
 * assistant message the user was replying to, and always keeps some of the newest turn.
 */
export function buildCompactTail(
  entries: SessionEntry[],
  keepTailChars: number = DEFAULT_KEEP_TAIL_CHARS,
): { text: string; keptTurns: number } {
  const blocks = renderBlocks(entries);
  if (keepTailChars <= 0 || blocks.length === 0) return { text: "", keptTurns: 0 };

  const tailFrom = (start: number): Block[] => {
    const repliedTo = blocks.slice(0, start).findLast((block) => block.kind === "assistant");
    return [...(repliedTo ? [repliedTo] : []), ...blocks.slice(start)];
  };

  const starts = blocks.flatMap((block, i) => (block.kind === "user" ? [i] : [])).reverse();
  if (starts.length === 0) starts.push(0);

  const format = (keptTurns: number, body: string) => ({
    text: `## Recent Turns (last ${keptTurns})${SEPARATOR}${body}`,
    keptTurns,
  });

  const overBudget = starts.findIndex((start) => join(tailFrom(start)).length > keepTailChars);
  const keptTurns = overBudget === -1 ? starts.length : overBudget;
  if (keptTurns > 0) return format(keptTurns, join(tailFrom(starts[keptTurns - 1])));

  const newest = tailFrom(starts[0]);
  const heading = format(1, "").text.length;
  const maxChars = keepTailChars * NEWEST_TURN_FACTOR - heading;
  const whole = join(newest);
  return format(1, whole.length <= maxChars ? whole : cutMiddle(newest, maxChars));
}
