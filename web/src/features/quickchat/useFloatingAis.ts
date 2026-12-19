import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type FloatingAi } from "../../lib/api";
import { toast } from "../../components/toast";
import { choiceOf, replyLanded } from "./floatingAis";

/**
 * Who can float as a chat on board `slug`, and who does (the choice is app wide; each board has its own teammates). The
 * list is small (the AIs and the board's teammates), so it is kept whole, and asked for again when the choice, a
 * sign-in or a chat's limit changes, when someone's rest is over, and when a list of it opens (`refresh`: the board
 * sends no event when a teammate is added or renamed). `save` shows the new choice at once and puts the old one back if
 * the board refuses it.
 */
export function useFloatingAis(slug: string | null) {
  const [ais, setAis] = useState<FloatingAi[] | null>(null);
  const current = useRef<FloatingAi[] | null>(null);
  current.current = ais;
  // Only the newest answer counts: the board may have changed, or the user's save gone out, since an older one was asked.
  const asked = useRef(0);
  const refresh = useCallback(() => {
    const n = ++asked.current;
    api.floatingAis(slug).then((r) => n === asked.current && setAis(r.ais), () => {});
  }, [slug]);
  useEffect(() => {
    // Another board: its teammates come with the answer, the AIs stay.
    setAis((l) => l?.filter((a) => !a.id.startsWith("teammate:")) ?? l);
    refresh();
    const off = onReconnect(refresh);
    let soon: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribe((e) => {
      const limit = e.type === "chat.updated" && !!e.chat?.accountBlock;
      if (!limit && e.type !== "core-agent.updated" && e.type !== "profile.updated" && e.type !== "floating-ais.updated" && e.type !== "claude-signin.updated") return;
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
  const save = useCallback((next: FloatingAi[]) => {
    const before = current.current;
    const n = ++asked.current;
    setAis(next);
    api.saveFloatingAis(slug, choiceOf(next)).then((r) => n === asked.current && setAis(r.ais), (e: Error) => {
      if (n === asked.current) setAis(before);
      toast(`Couldn't save the floating chats: ${e.message}`, { tone: "error" });
    });
  }, [slug]);
  return { ais, save, refresh };
}

/**
 * The "new reply" dots of one board's chats: a face gets one when a reply of its chat ends while its chat window (or
 * the phone's Ask tab on it) isn't open, and loses it when opened. Kept for this page only.
 */
export function useReplyDots(slug: string | null, openAi: string | null): Set<string> {
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  const running = useRef(new Map<string, boolean>());
  const open = useRef(openAi);
  open.current = openAi;
  useEffect(() => {
    running.current = new Map();
    setFresh(new Set());
    if (!slug) return;
    return subscribe((e) => {
      if (e.type === "chat.updated" && e.profile === slug && e.chat) {
        const ai = replyLanded(running.current, e.chat, open.current);
        if (ai) setFresh((s) => (s.has(ai) ? s : new Set(s).add(ai)));
      } else if (e.type === "chat.activity" && e.profile === slug) {
        // Replying: the board sends activity while a reply runs, so a reply that started in another tab counts too.
        if (e.activity) running.current.set(e.id, true);
      }
    });
  }, [slug]);
  useEffect(() => {
    if (!openAi) return;
    setFresh((s) => {
      if (!s.has(openAi)) return s;
      const n = new Set(s);
      n.delete(openAi);
      return n;
    });
  }, [openAi]);
  return fresh;
}
