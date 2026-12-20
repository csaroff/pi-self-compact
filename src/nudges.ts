export const NUDGE_SOFT_PERCENT = 70;
export const NUDGE_URGENT_PERCENT = 87;

export const INTERNAL_CUSTOM_TYPES = new Set([
  "self-compact-nudge",
  "self-compact-continue",
]);

function formatWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}k`;
}

/**
 * Cache-stable system prompt section describing the compaction contract.
 * Only depends on the active model's context window (never per-turn token counts).
 */
export function buildSystemPromptSection(contextWindow?: number): string {
  const ceilingLine = contextWindow
    ? `This model's context window is ~${formatWindow(contextWindow)} tokens. You will receive one-shot nudges at ${NUDGE_SOFT_PERCENT}% and ${NUDGE_URGENT_PERCENT}% usage.`
    : `You will receive one-shot nudges at ${NUDGE_SOFT_PERCENT}% and ${NUDGE_URGENT_PERCENT}% context usage.`;

  return [
    "## Context Compaction",
    ceilingLine,
    "- **Proactive:** You should call `compact_context` even before a nudge when finishing a major phase (e.g., investigation -> implementation, implementation -> verification) and earlier context is mostly stale.",
    `- **At ${NUDGE_SOFT_PERCENT}%:** Finish your current atomic unit of work (no rush), then call \`compact_context\` at a clean stopping point.`,
    `- **At ${NUDGE_URGENT_PERCENT}%:** Checkpoint immediately and call \`compact_context\` before automatic fallback compaction fires.`,
  ].join("\n");
}

export class NudgeTracker {
  private firedSoft = false;
  private firedUrgent = false;

  reset(): void {
    this.firedSoft = false;
    this.firedUrgent = false;
  }

  /**
   * Returns a one-shot steering message if a new threshold was crossed, or null.
   */
  check(percent: number | null | undefined): string | null {
    if (typeof percent !== "number" || !Number.isFinite(percent)) return null;

    if (percent >= NUDGE_URGENT_PERCENT && !this.firedUrgent) {
      this.firedSoft = true;
      this.firedUrgent = true;
      return (
        `[Context ~${Math.round(percent)}%] Approaching compaction ceiling. ` +
        `Checkpoint your current state and call \`compact_context\` now with a self-contained handoff brief.`
      );
    }

    if (percent >= NUDGE_SOFT_PERCENT && !this.firedSoft) {
      this.firedSoft = true;
      return (
        `[Context ~${Math.round(percent)}%] No rush — finish your current atomic unit of work, ` +
        `then call \`compact_context\` at a clean stopping point before starting the next phase.`
      );
    }

    return null;
  }
}
