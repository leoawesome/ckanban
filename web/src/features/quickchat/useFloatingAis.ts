import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type FloatingAi } from "../../lib/api";
import { toast } from "../../components/toast";
import { choiceOf, replyLanded } from "./floatingAis";

/**
 * Every AI on this Mac and which float as chats (app wide: the same on every board, browser and phone). The list is
 * small and fixed (one per Claude account, plus Codex, Gemini and Grok), so it is kept whole. `save` shows the new
 * choice at once and puts the old one back if the board refuses it.
 */
export function useFloatingAis() {
  const [ais, setAis] = useState<FloatingAi[] | null>(null);
  const current = useRef<FloatingAi[] | null>(null);
  current.current = ais;
  useEffect(() => {
    const load = () => void api.floatingAis().then((r) => setAis(r.ais), () => {});
    load();
    const off = onReconnect(load);
    const unsub = subscribe((e) => {
      if (e.type === "floating-ais.updated") setAis(e.ais);
    });
    return () => {
      off();
      unsub();
    };
  }, []);
  const save = useCallback((next: FloatingAi[]) => {
    const before = current.current;
    setAis(next);
    api.saveFloatingAis(choiceOf(next)).then((r) => setAis(r.ais), (e: Error) => {
      setAis(before);
      toast(`Couldn't save the floating AIs: ${e.message}`, { tone: "error" });
    });
  }, []);
  return { ais, save };
}

/**
 * The "new reply" dots of one board's AI chats: an AI gets one when a reply of its chat ends while its chat window (or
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
