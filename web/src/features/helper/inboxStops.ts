// The Inbox by keyboard: where the arrow keys stop, and which stop has the keyboard (InboxPage.tsx, Inbox.tsx).

/** A card or row, whose buttons all count as its place in the list. */
const PLACE = ".urgent-row, .inbox-entry, .inbox-older-head";

/** The stops from the top: the main button of each urgent card, each row, and the lists' own rows (Show more, Older, Snoozed, Retry). */
export function inboxStops(root: Element | null | undefined): HTMLButtonElement[] {
  const all = [...(root?.querySelectorAll<HTMLButtonElement>(".urgent-row, [role=menuitem]") ?? [])];
  return all.flatMap((el) => {
    // A sign-in card's main button can be off for a while: its other one then.
    if (el.matches(".urgent-row")) return el.querySelector<HTMLButtonElement>(".alert-open:not(:disabled)") ?? el.querySelector<HTMLButtonElement>(".alert-acts button:not(:disabled)") ?? [];
    return el.closest(".alert-menu, .row-more-menu") ? [] : el;
  });
}

/** Which stop `el` stands at, also from another button of the same card or row; -1: none. */
export function stopOf(stops: HTMLElement[], el: Element | null): number {
  const at = stops.indexOf(el as HTMLElement);
  const place = el?.closest(PLACE);
  return at >= 0 || !place ? at : stops.findIndex((s) => place.contains(s));
}

/** Puts the keyboard on stop `i`; past either end it goes round. */
export function focusStop(stops: HTMLElement[], i: number) {
  if (stops.length) stops[(i + stops.length) % stops.length].focus();
}

/** Where an arrow key, Home or End goes from stop `at` (-1: nothing has the keyboard); null for other keys. */
export function stepStop(key: string, at: number): number | null {
  switch (key) {
    case "ArrowDown": return at + 1;
    case "ArrowUp": return at < 0 ? -1 : at - 1;
    case "Home": return 0;
    case "End": return -1;
    default: return null;
  }
}
