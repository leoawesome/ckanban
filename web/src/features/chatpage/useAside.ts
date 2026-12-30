// The round arrow to the newest message steps aside while buttons of a ticket's row lie under it.
import { useEffect, useState, type RefObject } from "react";

/** What it must not cover: a row's button, a form's last line, a box's Send, the quick buttons. Not a form's answers: they
 *  are as wide as the row, so there is room to press them, and the arrow would be gone (with its "New") all along a form. */
const BUTTONS = ".tk > .btn, .tk .qfoot, .tk-reply > .btn, .tk .quick-row";
/** Space around the arrow. */
const ROOM = 4;

/** `shown`: the arrow stands there, by its look ("New" is wider); `rows`: changes with the chat's rows; `covers`: with what the
 *  message box covers, which moves the arrow. The browser itself says
 *  what comes under it, so nothing is measured while the chat scrolls. */
export function useAside(log: RefObject<HTMLElement | null>, shown: "arrow" | "new" | null, rows: unknown, covers: number): boolean {
  const [under, setUnder] = useState(false);
  useEffect(() => {
    const el = log.current;
    const arrow = el?.parentElement?.querySelector(".chat-jump > .jump-latest");
    if (!el || !arrow || typeof IntersectionObserver === "undefined") return setUnder(false);
    let io: IntersectionObserver | undefined;
    const on = new Set<Element>();
    const watch = () => {
      io?.disconnect();
      on.clear();
      const a = arrow.getBoundingClientRect(), b = el.getBoundingClientRect();
      const margin = [a.top - b.top, b.right - a.right, b.bottom - a.bottom, a.left - b.left].map((n) => `${Math.round(ROOM - n)}px`).join(" ");
      const targets = el.querySelectorAll(BUTTONS);
      if (!targets.length) return setUnder(false);
      io = new IntersectionObserver((l) => {
        for (const e of l) if (e.isIntersecting) on.add(e.target); else on.delete(e.target);
        setUnder(on.size > 0);
      }, { root: el, rootMargin: margin });
      for (const t of targets) io.observe(t);
    };
    watch();
    // A question opens or closes in its row, or the chat gets another size.
    const inRow = new MutationObserver((l) => { if (l.some((m) => (m.target as Element).closest(".tk"))) watch(); });
    inRow.observe(el, { childList: true, subtree: true });
    const size = new ResizeObserver(watch);
    size.observe(el, { box: "border-box" });
    return () => { io?.disconnect(); inRow.disconnect(); size.disconnect(); };
  }, [log, shown, rows, covers]);
  return under;
}
