import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type ChatPageState } from "../../lib/api";

/** Live updates come several at once (a line, a seen mark, a reply's end): one read for all of them. */
const GAP_MS = 250;

export interface ChatPageData {
  /** Null until it is read: nothing of the page shows then. */
  state: ChatPageState | null;
  reload: () => void;
  /** An answer that carries the whole state (the switch, the list of chats). */
  put: (s: ChatPageState) => void;
}

/** The Chat page's switch, chats and count, for the app shell (tab, icon column) and the page. Small while the page is off. */
export function useChatPage(): ChatPageData {
  const [state, setState] = useState<ChatPageState | null>(null);
  const latest = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The boards whose settings show here: where the chats are kept, and the teammates' home boards.
  const boards = useRef(new Set<string | null>());
  const home = useRef<string | null>(null);
  home.current = state?.on ? state.home : null;
  boards.current = new Set(state?.on ? [state.home, ...state.chats.flatMap((c) => c.homeBoard?.slug ?? [])] : []);
  const put = useCallback((s: ChatPageState) => { latest.current++; setState(s); }, []);
  const reload = useCallback(() => {
    const n = ++latest.current;
    // A failed read keeps what is shown; the next live update or reconnect reads again.
    api.chatPage().then((s) => { if (n === latest.current) setState(s); }).catch(() => {});
  }, []);
  useEffect(() => {
    const soon = () => { timer.current ??= setTimeout(() => { timer.current = null; reload(); }, GAP_MS); };
    reload();
    const off = [subscribe((e) => {
      if (e.type === "chatpage.updated" || e.type === "core-agent.updated" || (e.type === "profile.updated" && boards.current.has(e.slug)) || (e.type === "chat.updated" && e.profile === home.current && e.id.startsWith("home"))) soon();
    }), onReconnect(reload)];
    return () => {
      off.forEach((f) => f());
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      latest.current++;
    };
  }, [reload]);
  return { state, reload, put };
}
