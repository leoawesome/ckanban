// The teammates' own questions that wait for the user: rows of the list beside the chat, without a ticket.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { tapFailed } from "../../components/tapFailed";
import { api, onReconnect, subscribe, type PageQuestion } from "../../lib/api";
import { snoozeBody, snoozeUntil, type SnoozeLength } from "../../lib/snooze";
import type { HomeView } from "./homeView";
import { useSnoozeEnd } from "./useAllTickets";

/** Live updates come several at once: one read for all of them. */
const GAP_MS = 250;

export interface Questions {
  /** Newest first, with those put off. */
  list: PageQuestion[];
  /** The last read failed (`list`: what the one before it said). */
  failed: boolean;
  reload: () => void;
  /** Throws when it wasn't sent; the list is read again then. */
  answer: (q: PageQuestion, m: { text: string; typed: boolean; requestId: string }, signal: AbortSignal) => Promise<void>;
  /** At once on the screen. False: it failed, the row is back and a message says so. */
  dismiss: (q: PageQuestion) => Promise<boolean>;
  reopen: (q: PageQuestion) => Promise<boolean>;
  snooze: (q: PageQuestion, len: SnoozeLength, now: number) => Promise<boolean>;
  unsnooze: (q: PageQuestion) => Promise<boolean>;
  /** Opens its teammate's chat at the message that asked. */
  show: (q: PageQuestion) => void;
}
const off = async () => false;
export const QuestionsContext = createContext<Questions>({ list: [], failed: false, reload: () => {}, answer: async () => {}, dismiss: off, reopen: off, snooze: off, unsnooze: off, show: () => {} });
export const useQuestionList = () => useContext(QuestionsContext);

/** The row's key in the list (`useListed`). A ticket's has a "/". */
export const questionKey = (q: Pick<PageQuestion, "id">) => `question:${q.id}`;
/** Those that need the user now; `bot`: only this teammate's. */
export const asking = (list: PageQuestion[], bot?: string) => list.filter((q) => !q.snoozedUntil && (bot === undefined || q.bot === bot));
/** In the list of a teammate with a home board: its own. */
export const viewedQuestions = (list: PageQuestion[], view: HomeView | null | undefined) => (view && !view.all ? list.filter((q) => q.bot === view.bot) : list);

export function useQuestions(): Omit<Questions, "show"> {
  const [got, setGot] = useState<{ list: PageQuestion[]; failed: boolean }>({ list: [], failed: false });
  /** Reads and changes by number: an older answer never replaces a newer one. */
  const latest = useRef(0);
  /** Changes on their way. What is drawn here stays until the last one is told. */
  const going = useRef(0);
  const reload = useCallback(() => {
    if (going.current) return;
    const n = ++latest.current;
    api.pageQuestions().then((r) => { if (n === latest.current) setGot({ list: r.questions ?? [], failed: false }); })
      // Switched off meanwhile: the page goes, and says nothing of this.
      .catch((e: { status?: number }) => { if (n === latest.current && e.status !== 409) setGot((g) => ({ ...g, failed: true })); });
  }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => { timer ??= setTimeout(() => { timer = null; reload(); }, GAP_MS); };
    reload();
    const offs = [subscribe((e) => { if (e.type === "chatpage.updated" || e.type === "core-agent.updated") soon(); }), onReconnect(reload)];
    return () => { offs.forEach((f) => f()); if (timer) clearTimeout(timer); latest.current++; };
  }, [reload]);
  useSnoozeEnd(got.list, reload);
  const actions = useMemo(() => {
    const change = async (draw: ((l: PageQuestion[]) => PageQuestion[]) | null, save: () => Promise<{ questions: PageQuestion[] }>) => {
      const n = ++latest.current;
      going.current++;
      if (draw) setGot((g) => ({ ...g, list: draw(g.list) }));
      let now: PageQuestion[] | null = null;
      try {
        now = (await save()).questions;
      } finally {
        // With another change on its way, this answer may not know of it yet.
        if (!--going.current) { if (now && n === latest.current) setGot({ list: now, failed: false }); else reload(); }
      }
    };
    const press = (q: PageQuestion, words: string, draw: (l: PageQuestion[]) => PageQuestion[], ...what: Parameters<typeof api.pressQuestion> extends [string, ...infer R] ? R : never) =>
      change(draw, () => api.pressQuestion(q.id, ...what)).then(() => true, (e) => {
        setGot((g) => ({ ...g, list: g.list.some((x) => x.id === q.id) ? g.list.map((x) => (x.id === q.id ? q : x)) : [...g.list, q].sort((a, b) => b.at.localeCompare(a.at)) }));
        tapFailed(e, words, q.title);
        return false;
      });
    const until = (q: PageQuestion, end: string | null) => (l: PageQuestion[]) => l.map((x) => (x.id === q.id ? { ...x, snoozedUntil: end } : x));
    return {
      answer: (q: PageQuestion, m: { text: string; typed: boolean; requestId: string }, signal: AbortSignal) => change(null, () => api.answerQuestion(q.id, { ...m, rev: q.rev }, signal)),
      dismiss: (q: PageQuestion) => press(q, "dismiss", (l) => l.filter((x) => x.id !== q.id), "dismiss"),
      reopen: (q: PageQuestion) => change(null, () => api.pressQuestion(q.id, "reopen")).then(() => true, (e) => { tapFailed(e, "bring back", q.title); return false; }),
      snooze: (q: PageQuestion, len: SnoozeLength, now: number) => press(q, "snooze", until(q, snoozeUntil(len, now)), "snooze", snoozeBody(len, now)),
      unsnooze: (q: PageQuestion) => press(q, "unsnooze", until(q, null), "unsnooze"),
    };
  }, [reload]);
  return useMemo(() => ({ ...got, reload, ...actions }), [got, reload, actions]);
}
