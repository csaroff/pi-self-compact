import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { INTERNAL_CUSTOM_TYPES } from "./nudges.ts";

export interface CommitRecord {
  hash: string;
  subject: string;
}

export interface LedgerData {
  createdFiles: string[];
  modifiedFiles: string[];
  commits: CommitRecord[];
  userMessages: string[];
}

export interface SelfCompactDetails {
  version: 1;
  ledger: LedgerData;
  keptTurns: number;
  keepTailTurns: number | null;
}

const MAX_COMMITS = 8;
const MAX_USER_MESSAGES = 15;
const MAX_USER_LINE_CHARS = 200;

const COMMIT_RE = /^\[[^\]]+\s+([0-9a-f]{7,12})\]\s+(.+)$/gm;
const GIT_COMMIT_RE = /\bgit\b[^\n;&|]*\bcommit\b/;
const LOG_LINE_RE = /^([0-9a-f]{7,40}) (?:\([^)]*\) )?(.+)$/gm;
const XML_NOISE_RE = /<(system-reminder|ide_opened_file|command-message|context-window-usage)[^>]*>[\s\S]*?<\/\1>/g;

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && "type" in part && part.type === "text" && typeof (part as { text?: unknown }).text === "string") {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.join("\n");
}

function absolutePath(path: string, cwd: string): string {
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(cwd, path);
}

/** Show paths inside the working directory relative to it, and others in full. */
function displayPath(path: string, cwd: string): string {
  const fromCwd = relative(cwd, path);
  return fromCwd.startsWith("..") || isAbsolute(fromCwd) ? path : fromCwd;
}

function extractCodemodeFileOps(
  code: string,
  created: Set<string>,
  modified: Set<string>,
): void {
  // Match tools.edit({ path: "..." }), tools.write({ path: "..." })
  const callRe = /tools\.(edit|write)\s*\(\s*\{[^}]*?\bpath\s*:\s*["'`]([^"'`]+)["'`]/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(code)) !== null) {
    const [, tool, filePath] = match;
    if (tool === "write") created.add(filePath);
    else if (tool === "edit") modified.add(filePath);
  }
}

/**
 * Find commits made by a bash call, from git's own message or a following `git log`.
 * A log line only counts if its subject was in the command, since logs list older commits too.
 */
function findCommits(command: string, output: string): CommitRecord[] {
  const found = [...output.matchAll(COMMIT_RE)];
  if (GIT_COMMIT_RE.test(command)) {
    found.push(...[...output.matchAll(LOG_LINE_RE)].filter(([, , subject]) => command.includes(subject.trim())));
  }
  return found.map(([, hash, subject]) => ({ hash: hash.slice(0, 7), subject: subject.trim() }));
}

function cleanUserLine(raw: string): string {
  const stripped = raw.replace(XML_NOISE_RE, "").trim();
  if (!stripped) return "";
  // Collapse whitespace to a single line
  const oneLine = stripped.replace(/\s+/g, " ").trim();
  if (oneLine.length <= MAX_USER_LINE_CHARS) return oneLine;
  return oneLine.slice(0, MAX_USER_LINE_CHARS - 1) + "…";
}

function findPrevLedger(entries: SessionEntry[]): LedgerData | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "compaction") {
      const details = entry.details as Partial<SelfCompactDetails> | undefined;
      if (details?.version === 1 && details.ledger) {
        return details.ledger;
      }
      // Fall back to default pi compaction details if present
      const defaultDetails = entry.details as { modifiedFiles?: unknown } | undefined;
      if (Array.isArray(defaultDetails?.modifiedFiles)) {
        return {
          createdFiles: [],
          modifiedFiles: defaultDetails.modifiedFiles.filter((x): x is string => typeof x === "string"),
          commits: [],
          userMessages: [],
        };
      }
      return undefined;
    }
  }
  return undefined;
}

/**
 * Deterministically extract files, git commits, and recent user messages
 * from the session branch, merging cumulatively with any prior compaction ledger.
 */
export function extractLedger(
  entries: SessionEntry[],
  cwd: string,
  extraFileOps?: { written?: Iterable<string>; edited?: Iterable<string> },
): LedgerData {
  const prev = findPrevLedger(entries);

  const created = new Set<string>(prev?.createdFiles ?? []);
  const modified = new Set<string>(prev?.modifiedFiles ?? []);
  const commits: CommitRecord[] = [...(prev?.commits ?? [])];
  const seenCommitHashes = new Set<string>(commits.map((c) => c.hash.slice(0, 7)));
  const bashCommands = new Map<string, string>();
  const userMessages: string[] = [...(prev?.userMessages ?? [])];

  if (extraFileOps) {
    for (const f of extraFileOps.written ?? []) created.add(f);
    for (const f of extraFileOps.edited ?? []) modified.add(f);
  }

  // Only scan entries after the last compaction to avoid duplicating previous data
  let startIdx = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].type === "compaction") {
      startIdx = i + 1;
      break;
    }
  }

  for (let i = startIdx; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.type === "custom_message") {
      if (INTERNAL_CUSTOM_TYPES.has(entry.customType)) continue;
      continue;
    }
    if (entry.type !== "message") continue;

    const msg = entry.message;
    if (msg.role === "user") {
      const line = cleanUserLine(extractTextContent(msg.content));
      if (line) {
        userMessages.push(line);
      }
      continue;
    }

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object" || part.type !== "toolCall") continue;
        const name = (part as { name?: string }).name ?? "";
        const args = (part as { arguments?: Record<string, unknown> }).arguments ?? {};
        const filePath = typeof args.path === "string" ? args.path : undefined;

        if (name === "write" && filePath) {
          created.add(filePath);
        } else if (name === "edit" && filePath) {
          modified.add(filePath);
        } else if (name === "bash" && typeof args.command === "string") {
          bashCommands.set(part.id, args.command);
        } else if (name === "codemode" && typeof args.code === "string") {
          extractCodemodeFileOps(args.code, created, modified);
        }
      }
      continue;
    }

    if (msg.role === "toolResult" && msg.toolName === "bash") {
      const text = extractTextContent(msg.content);
      for (const commit of findCommits(bashCommands.get(msg.toolCallId) ?? "", text)) {
        if (seenCommitHashes.has(commit.hash)) continue;
        seenCommitHashes.add(commit.hash);
        commits.push(commit);
      }
    }
  }

  // The same file may be named by relative and absolute paths, so resolve before deduplicating.
  const createdFiles = new Set([...created].map((path) => absolutePath(path, cwd)));
  const modifiedFiles = new Set([...modified].map((path) => absolutePath(path, cwd)));

  return {
    createdFiles: [...createdFiles].sort(),
    modifiedFiles: [...modifiedFiles].filter((path) => !createdFiles.has(path)).sort(),
    commits: commits.slice(-MAX_COMMITS),
    userMessages: userMessages.slice(-MAX_USER_MESSAGES),
  };
}

export function formatLedger(ledger: LedgerData, cwd: string): string {
  const sections: string[] = [];

  const listFiles = (paths: string[]) => paths.map((path) => displayPath(path, cwd)).join(", ");
  const fileLines: string[] = [];
  if (ledger.createdFiles.length > 0) fileLines.push(`- Created: ${listFiles(ledger.createdFiles)}`);
  if (ledger.modifiedFiles.length > 0) fileLines.push(`- Modified: ${listFiles(ledger.modifiedFiles)}`);
  if (fileLines.length > 0) {
    const heading = "## [Files And Changes] (may be incomplete, e.g. files edited via bash)";
    sections.push([heading, ...fileLines].join("\n"));
  }

  if (ledger.commits.length > 0) {
    const lines = [
      "## [Commits]",
      ...ledger.commits.map((c) => `- \`${c.hash}\`: ${c.subject}`),
    ];
    sections.push(lines.join("\n"));
  }

  if (ledger.userMessages.length > 0) {
    const lines = [
      "## [User Messages]",
      ...ledger.userMessages.map((m) => `- ${m}`),
    ];
    sections.push(lines.join("\n"));
  }

  return sections.join("\n\n");
}
