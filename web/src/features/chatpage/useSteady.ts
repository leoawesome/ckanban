import { useRef, useState, type FocusEvent } from "react";
import type { PageChat } from "../../lib/api";

/** `chats` in the order `kept` had them; who came since stands at the end. */
export function inOrder(chats: PageChat[], kept: string[]): PageChat[] {
  const at = new Map(kept.map((bot, i) => [bot, i]));
  return [...chats].sort((a, b) => (at.get(a.bot) ?? kept.length) - (at.get(b.bot) ?? kept.length));
}

/** The list's order holds still while the pointer or the keyboard is in it (`always`: as long as it shows), so no row
 *  moves away under a click. `hold` goes on the list's box. */
export function useSteady(chats: PageChat[], always = false) {
  const [pointer, setPointer] = useState(false);
  const [keys, setKeys] = useState(false);
  const kept = useRef<string[]>([]);
  const list = (always || pointer || keys) && kept.current.length ? inOrder(chats, kept.current) : chats;
  kept.current = list.map((c) => c.bot);
  return {
    list,
    hold: {
      onPointerEnter: () => setPointer(true),
      onPointerLeave: () => setPointer(false),
      // A click leaves the focus there too; only a keyboard's shows a ring.
      onFocus: (e: FocusEvent<HTMLElement>) => setKeys(e.target.matches(":focus-visible")),
      onBlur: (e: FocusEvent<HTMLElement>) => { if (!e.currentTarget.contains(e.relatedTarget)) setKeys(false); },
    },
  };
}
