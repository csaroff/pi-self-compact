export const CAPPED_CONTEXT_WINDOW = 500_000;

/**
 * Treat models with more than 500k of context as 500k ones so sessions compact while they are still sharp.
 *
 * Changes the live model because Pi reads its window for the footer, usage percentage,
 * and automatic compaction. Pi can replace that object (model switch, catalog refresh),
 * so call this again before relying on the window. Returns whether the window changed.
 */
export function capContextWindow(model: { contextWindow: number } | undefined): boolean {
  if (!model || model.contextWindow <= CAPPED_CONTEXT_WINDOW) return false;
  model.contextWindow = CAPPED_CONTEXT_WINDOW;
  return true;
}
