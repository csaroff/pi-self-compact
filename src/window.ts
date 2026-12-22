const MILLION_TOKENS = 1_000_000;
export const CAPPED_CONTEXT_WINDOW = 500_000;

/**
 * Treat 1M-context models as 500k ones so sessions compact while they are still sharp.
 *
 * Changes the live model because Pi reads its window for the footer, usage percentage,
 * and automatic compaction. Pi can replace that object (model switch, catalog refresh),
 * so call this again before relying on the window.
 */
export function capContextWindow(model: { contextWindow: number } | undefined): void {
  if (model && model.contextWindow >= MILLION_TOKENS) {
    model.contextWindow = CAPPED_CONTEXT_WINDOW;
  }
}
