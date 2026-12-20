import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractTextContent } from "./ledger.ts";
import { INTERNAL_CUSTOM_TYPES } from "./nudges.ts";

const QUERY_PAGE_SIZE = 5;
const RANGE_PAGE_SIZE = 20;
const MAX_EXPAND_CHARS = 50_000;
const SNIPPET_RADIUS = 160;

export interface RecallParams {
  query?: string;
  range?: [number, number];
  expand?: number[];
  page?: number;
}

interface SearchableEntry {
  index: number;
  role: string;
  text: string;
}

function renderEntryText(entry: SessionEntry): { role: string; text: string } | null {
  if (entry.type === "custom_message") {
    if (INTERNAL_CUSTOM_TYPES.has(entry.customType)) return null;
    const text = extractTextContent(entry.content).trim();
    return text ? { role: `ext:${entry.customType}`, text } : null;
  }

  if (entry.type !== "message") return null;
  const msg = entry.message;

  if (msg.role === "user") {
    const text = extractTextContent(msg.content).trim();
    return text ? { role: "user", text } : null;
  }

  if (msg.role === "bashExecution") {
    const cmd = (msg as { command?: string }).command ?? "";
    const out = (msg as { output?: string }).output ?? "";
    return { role: "bash", text: `$ ${cmd}\n${out}`.trim() };
  }

  if (msg.role === "toolResult") {
    const text = extractTextContent(msg.content).trim();
    return { role: `toolResult:${msg.toolName}`, text };
  }

  if (msg.role === "assistant") {
    const parts: string[] = [];
    const content: unknown = msg.content;
    if (typeof content === "string") {
      if (content.trim()) parts.push(content.trim());
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof (part as { text?: unknown }).text === "string") {
          parts.push((part as { text: string }).text.trim());
        } else if (part.type === "toolCall") {
          const name = (part as { name?: string }).name ?? "tool";
          const args = JSON.stringify((part as { arguments?: unknown }).arguments ?? {});
          parts.push(`[toolCall: ${name}(${args})]`);
        }
      }
    }
    const text = parts.filter(Boolean).join("\n");
    return text ? { role: "assistant", text } : null;
  }

  return null;
}

function buildIndex(entries: SessionEntry[]): SearchableEntry[] {
  const out: SearchableEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const rendered = renderEntryText(entries[i]);
    if (rendered) {
      out.push({ index: i, role: rendered.role, text: rendered.text });
    }
  }
  return out;
}

function buildSnippet(text: string, matchPos: number): string {
  const start = Math.max(0, matchPos - SNIPPET_RADIUS);
  const end = Math.min(text.length, matchPos + SNIPPET_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

export function runRecall(entries: SessionEntry[], params: RecallParams): string {
  const indexed = buildIndex(entries);
  const byIndex = new Map(indexed.map((e) => [e.index, e]));
  const page = Math.max(1, Math.floor(params.page ?? 1));

  // Mode 1: expand exact entry indices
  if (params.expand && params.expand.length > 0) {
    const blocks: string[] = [];
    let used = 0;
    for (const rawIdx of params.expand) {
      const idx = Math.floor(rawIdx);
      const item = byIndex.get(idx);
      if (!item) {
        blocks.push(`=== #${idx} (not found or non-message entry) ===`);
        continue;
      }
      const header = `=== #${item.index} [${item.role}] ===\n`;
      const remaining = MAX_EXPAND_CHARS - used - header.length;
      if (remaining <= 0) {
        blocks.push(`...(output capped at ${MAX_EXPAND_CHARS} chars)...`);
        break;
      }
      const body =
        item.text.length > remaining
          ? item.text.slice(0, remaining) + "\n...(truncated)..."
          : item.text;
      blocks.push(header + body);
      used += header.length + body.length;
    }
    return blocks.join("\n\n");
  }

  // Mode 2: range [from, to]
  if (params.range && params.range.length === 2) {
    const from = Math.max(0, Math.floor(params.range[0]));
    const to = Math.max(from, Math.floor(params.range[1]));
    const inRange = indexed.filter((e) => e.index >= from && e.index <= to);
    if (inRange.length === 0) {
      return `No entries found in range #${from}..#${to}.`;
    }
    const totalPages = Math.ceil(inRange.length / RANGE_PAGE_SIZE);
    const clampedPage = Math.min(page, totalPages);
    const slice = inRange.slice((clampedPage - 1) * RANGE_PAGE_SIZE, clampedPage * RANGE_PAGE_SIZE);
    const lines = slice.map((e) => {
      const preview = e.text.replace(/\s+/g, " ").trim();
      const clipped = preview.length > 240 ? preview.slice(0, 239) + "…" : preview;
      return `#${e.index} [${e.role}] ${clipped}`;
    });
    if (clampedPage < totalPages) {
      lines.push(`\n--- Page ${clampedPage}/${totalPages}. Pass page:${clampedPage + 1} for more. ---`);
    }
    return lines.join("\n");
  }

  // Mode 3: query search (regex or multi-word keyword match)
  const query = params.query?.trim();
  if (!query) {
    return "Provide one of: query (search string), range ([from, to]), or expand ([N, ...]).";
  }

  let regex: RegExp | null = null;
  try {
    regex = new RegExp(query, "gi");
  } catch {
    regex = null;
  }

  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  const scored: { item: SearchableEntry; score: number; matchPos: number }[] = [];
  for (const item of indexed) {
    let score = 0;
    let firstPos = -1;

    if (regex) {
      regex.lastIndex = 0;
      const matches = [...item.text.matchAll(regex)];
      if (matches.length > 0) {
        score += matches.length * 3;
        firstPos = matches[0].index ?? 0;
      }
    }

    if (score === 0 && terms.length > 1) {
      const lower = item.text.toLowerCase();
      let matchedTerms = 0;
      for (const term of terms) {
        const pos = lower.indexOf(term);
        if (pos >= 0) {
          matchedTerms++;
          if (firstPos < 0 || pos < firstPos) firstPos = pos;
        }
      }
      if (matchedTerms > 0) {
        score += matchedTerms * 2;
      }
    }

    if (score > 0) {
      scored.push({ item, score, matchPos: Math.max(0, firstPos) });
    }
  }

  if (scored.length === 0) {
    return `No matches for "${query}" in this session (${entries.length} entries).`;
  }

  // Sort by score descending, then recency (higher index) descending
  scored.sort((a, b) => b.score - a.score || b.item.index - a.item.index);

  const totalPages = Math.ceil(scored.length / QUERY_PAGE_SIZE);
  const clampedPage = Math.min(page, totalPages);
  const slice = scored.slice((clampedPage - 1) * QUERY_PAGE_SIZE, clampedPage * QUERY_PAGE_SIZE);

  const lines = slice.map(({ item, matchPos }) => {
    const snippet = buildSnippet(item.text, matchPos);
    return `#${item.index} [${item.role}]\n${snippet}`;
  });

  const footer: string[] = [
    `Showing ${slice.length} of ${scored.length} matches (page ${clampedPage}/${totalPages}).`,
    `Use expand:[N] for full entry text or range:[N-2, N+2] for surrounding context.`,
  ];
  if (clampedPage < totalPages) {
    footer.push(`Pass page:${clampedPage + 1} for more matches.`);
  }

  return `${lines.join("\n\n")}\n\n--- ${footer.join(" ")} ---`;
}
