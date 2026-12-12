/** Shortest typed text that can name an action: one or two letters would lift actions above most ticket searches. */
const MIN_NAME = 3;

/**
 * True when the typed text names this action: it starts the label or one of its words ("board set", "settings" for
 * "Board settings"). Then the bar lists the actions first, so Enter runs the action and not a ticket that mentions it.
 */
export function namesAction(label: string, query: string): boolean {
  const q = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (q.length < MIN_NAME) return false;
  const l = label.toLowerCase();
  return l.startsWith(q) || l.includes(` ${q}`);
}
