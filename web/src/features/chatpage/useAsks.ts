// A chat opened at a ticket's question (`ChatPlace.asks`): it scrolls to the ticket's row, once that is there.
import { useEffect, useRef, type RefObject } from "react";
import type { ChatPlace } from "./place";
import type { PageChatData } from "./usePageChat";

type Asks = NonNullable<ChatPlace["asks"]>;

/** The line comes some seconds after the ticket asks: an alert can be faster. */
const WAIT_MS = 15_000;
/** So many older pages at most: a question that stood that long ago opens in its ticket. */
const PAGES = 10;

export function useAsks({ asks, behind, reveal, scroller, view, older, loadOlder, stick, onThere, onMissing }: Pick<PageChatData, "view" | "older" | "loadOlder"> & {
  asks: Asks | undefined;
  scroller: RefObject<HTMLElement | null>;
  /** Tickets named only above a fresh start's line, which hides them, and the way to show them. */
  behind: ReadonlySet<string>;
  reveal: () => void;
  /** The chat follows its end while this is true. */
  stick: { current: boolean };
  onThere: () => void;
  /** The chat doesn't have it. */
  onMissing: (t: Asks) => void;
}) {
  const key = asks && `${asks.board}/${asks.id}`;
  const pages = useRef(0);
  const missing = useRef(onMissing);
  missing.current = onMissing;
  useEffect(() => {
    if (!asks) return;
    pages.current = 0;
    const timer = setTimeout(() => missing.current(asks), WAIT_MS);
    return () => clearTimeout(timer);
  }, [key]);
  // After every read, older page or live line, until it is there.
  useEffect(() => {
    const el = scroller.current;
    if (!key || !view || !el) return;
    const row = el.querySelector<HTMLElement>(`.tk[data-tk="${CSS.escape(key)}"]`);
    if (row) {
      stick.current = false;
      row.scrollIntoView({ block: "start" });
      // The keyboard and a screen reader go on from the ticket.
      row.querySelector<HTMLElement>(".tk-go")?.focus({ preventScroll: true });
      return onThere();
    }
    if (behind.has(key)) return reveal();
    if (view.older && older === "idle" && pages.current < PAGES) {
      pages.current++;
      loadOlder();
    }
  }, [key, view, older, behind]);
}
