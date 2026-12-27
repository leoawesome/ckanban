// Where the news since the user's last look begins: the "New" line in the chat (`firstNews` in chatRows.ts finds its place).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { usedLately } from "../../app/newVersion";
import type { PageChat } from "../../lib/api";

/** Nobody used the window for so long: news that comes now is news since the last look, also with the chat in front. Longer
 *  than READS_MS in LiveChat.tsx, so a few quiet minutes of reading don't move the line. */
const AWAY_MS = 600_000;
/** Back at the window the connection may have been asleep: for so long, news it brings counts as from before. */
const CATCH_UP_MS = 10_000;

/** The last look that this visit began with; null: nothing was new. It stays when the count clears, until another chat is
 *  chosen, the page is left, or newer news waits when the user comes back. Kept on the page only. */
export function useNewFrom(chat: PageChat): string | null {
  const [from, setFrom] = useState(chat.fresh > 0 ? chat.seenAt ?? null : null);
  const backUntil = useRef(0);
  const look = () => {
    if (!(chat.fresh > 0) || !chat.seenAt) return;
    if (document.visibilityState === "visible" && Date.now() > backUntil.current && usedLately(AWAY_MS)) return;
    backUntil.current = 0;
    setFrom(chat.seenAt);
  };
  const latest = useRef(look);
  latest.current = look;
  useLayoutEffect(() => latest.current(), [chat.fresh, chat.seenAt]);
  useEffect(() => {
    const on = () => {
      if (document.visibilityState !== "visible") return;
      backUntil.current = Date.now() + CATCH_UP_MS;
      latest.current();
    };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return from;
}
