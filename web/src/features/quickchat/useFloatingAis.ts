import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type FloatingAi } from "../../lib/api";
import { toast } from "../../components/toast";
import { type ChatLike, choiceOf, replyLanded, sameSet, thinkingFaces } from "./floatingAis";

/**
 * Who can float as a chat on board `slug`, and who does (the choice is app wide; each board has its own teammates). The
 * list is small (the AIs and the board's teammates), so it is kept whole, and asked for again when the choice, a
 * sign-in or a chat's limit changes, when someone's rest is over, and when a list of it opens (`refresh`: the board
 * sends no event when a teammate is added or renamed). `save` shows the new choice at once and puts the old one back if
 * the board refuses it.
 */
export function useFloatingAis(slug: string | null) {
  const [ais, setAis] = useState<FloatingAi[] | null>(null);
  // Only the newest answer counts: the board may have changed, or the user's save gone out, since an older one was asked.
  const asked = useRef(0);
  const refresh = useCallback(() => {
    const n = ++asked.current;
    api.floatingAis(slug).then((r) => n === asked.current && setAis(r.ais), () => {});
  }, [slug]);
  useEffect(() => {
    setAis(null);
    refresh();
    const off = onReconnect(refresh);
    let soon: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribe((e) => {
      const limit = e.type === "chat.updated" && !!e.chat?.accountBlock;
      if (!limit && e.type !== "core-agent.updated" && e.type !== "profile.updated" && e.type !== "floating-ais.updated" && e.type !== "claude-signin.updated" && e.type !== "claude-accounts.updated") return;
      soon ??= setTimeout(() => {
        soon = null;
        refresh();
      }, 300);
    });
    return () => {
      off();
      unsub();
      if (soon) clearTimeout(soon);
    };
  }, [refresh]);
  // The first one back from its rest (a timer can't wait longer than a day or so; a later one is set then).
  const back = ais?.flatMap((a) => (a.restsTill ? [Date.parse(a.restsTill)] : [])).reduce((a, b) => Math.min(a, b), Infinity) ?? Infinity;
  useEffect(() => {
    if (!Number.isFinite(back)) return;
    const timer = setTimeout(refresh, Math.min(Math.max(back - Date.now(), 0) + 5_000, 12 * 3_600_000));
    return () => clearTimeout(timer);
  }, [back, refresh]);
  const save = useCallback((next: FloatingAi[], before: FloatingAi[]) => {
    const n = ++asked.current;
    setAis(next);
    api.saveFloatingAis(slug, choiceOf(next, before)).then((r) => n === asked.current && setAis(r.ais), (e: Error) => {
      if (n === asked.current) {
        setAis(before);
        refresh();
      }
      toast(`Couldn't save the floating chats: ${e.message}`, { tone: "error" });
    });
  }, [slug, refresh]);
  return { ais, save, refresh };
}

/**
 * The faces' news on one board's chats. `thinking`: the faces with a chat replying while that chat isn't open (from
 * the chats list on load and on reconnect, then from live events). `fresh`: the "new reply" dots, a face gets one when
 * a reply of its chat ends while its chat window (or the phone's Ask tab on it) isn't open, and loses it when opened.
 * Kept for this page only.
 */
export function useReplyDots(slug: string | null, openAi: string | null): { fresh: Set<string>; thinking: Set<string> } {
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  const [thinking, setThinking] = useState<Set<string>>(() => new Set());
  const seen = useRef(new Map<string, ChatLike>());
  const open = useRef(openAi);
  open.current = openAi;
  const recount = useCallback(() => {
    const next = thinkingFaces(seen.current, open.current);
    setThinking((s) => (sameSet(s, next) ? s : next));
  }, []);
  useEffect(() => {
    seen.current = new Map();
    setFresh(new Set());
    setThinking(new Set());
    if (!slug) return;
    let gone = false;
    const landed = (ai: string | null) => {
      if (ai) setFresh((s) => (s.has(ai) ? s : new Set(s).add(ai)));
    };
    // The starting state: one page of the newest chats (a reply bumps its chat to the top, so a running one is there).
    const load = () => api.chats(slug).then(({ chats }) => {
      if (gone) return;
      for (const c of chats) {
        const was = seen.current.get(c.id);
        // Every chat is kept, so its face is known when a later reply's activity arrives.
        if (!was || (was.running && !c.running)) landed(replyLanded(seen.current, c, open.current));
      }
      recount();
    }, () => {});
    load();
    const off = onReconnect(load);
    const unsub = subscribe((e) => {
      if (e.type === "chat.updated" && e.profile === slug) {
        if (e.chat) landed(replyLanded(seen.current, e.chat, open.current));
        else seen.current.delete(e.id);
        recount();
      } else if (e.type === "chat.activity" && e.profile === slug) {
        // Replying: the board sends activity while a reply runs, so a reply that started in another tab counts too.
        const c = seen.current.get(e.id);
        if (e.activity && c && !c.running) {
          seen.current.set(e.id, { ...c, running: true });
          recount();
        }
      }
    });
    return () => {
      gone = true;
      off();
      unsub();
    };
  }, [slug, recount]);
  useEffect(() => {
    recount();
    if (!openAi) return;
    setFresh((s) => {
      if (!s.has(openAi)) return s;
      const n = new Set(s);
      n.delete(openAi);
      return n;
    });
  }, [openAi, recount]);
  return { fresh, thinking };
}
