// The Memory page: one memory for every teammate. A search and Add on top, then a switch between this board's
// memory and the one for all boards. The open side shows its rules (in the prompt in full) and its facts by topic (only
// their titles are), side by side on desktop; a search shows what it finds on both. Under them the clean-up with every
// change (CleanUp.tsx). Claude's own memory of the project is this board's last group of facts, to read only.
import { usePageScroll } from "../settings/pageScroll";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, subscribe, type MemoryChanges, type MemoryFact, type MemoryLine, type MemoryOwn, type MemoryRule, type MemoryView } from "../../lib/api";
import { LoadState } from "../../components/formParts";
import { BoardIcon, ChevronRightIcon, GlobeIcon, PlusIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { CleanUp } from "./CleanUp";
import { LineSheet } from "./LineSheet";
import { byTopic, countText, foundText, inMemory, landed, openedText, SIDES, sourceText, WITH_YOU } from "./memoryText";

/** The rules a side shows before "Show all". */
const FIRST = 5;

type Side = MemoryLine["scope"];
const EMPTY = {
  board: { rules: "No rules for this board yet. They come from your corrections, or add one.", facts: "No facts about this board yet. Add what is true about the project, like a price or an address." },
  all: { rules: "No rules for all boards yet. Add one that every teammate should follow, whatever the board.", facts: "No facts for all boards yet. Add what is true everywhere, like your name or your time zone." },
};
const topicKey = (side: Side, topic: string) => `${side}:${topic.toLowerCase()}`;

/** Reads `get` for a board; a background refresh keeps the last answer and error until one succeeds. */
export function useBoardRead<T>(slug: string, get: (slug: string) => Promise<T>) {
  const [result, setResult] = useState<{ slug: string; value: T | null; error: string | null }>();
  const latest = useRef(0);
  const put = useCallback((value: T) => { latest.current++; setResult({ slug, value, error: null }); }, [slug]);
  const load = useCallback(async (retry = false) => {
    const request = ++latest.current;
    if (retry) setResult((old) => old && { ...old, error: null });
    try {
      const value = await get(slug);
      if (request === latest.current) setResult({ slug, value, error: null });
    } catch (e) {
      if (request !== latest.current) return;
      const error = (e instanceof Error && e.message) || "The memory can’t be read.";
      setResult((old) => ({ slug, error, value: old?.slug === slug ? old.value : null }));
    }
  }, [slug, get]);
  useEffect(() => { void load(); return () => { latest.current++; }; }, [load]);
  const current = result?.slug === slug ? result : null;
  return { value: current?.value ?? null, error: current?.error ?? null, load, put };
}

/** A row that opens under itself: its words, a small line, and what `children` shows once open. */
function Row({ id, title, small, open, onToggle, children }: { id: string; title: string; small: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <div className="mem-line" data-line={id}>
      <button type="button" className="mem-line-b" aria-expanded={open} onClick={onToggle}>
        <span className="mem-t">{title}</span>
        {small && <small>{small}</small>}
      </button>
      {open && <div className="mem-more">{children}</div>}
    </div>
  );
}

/** A file of Claude's own memory, read when its row opens. */
function OwnText({ slug, own }: { slug: string; own: MemoryOwn }) {
  const get = useCallback((s: string) => api.openMemory(s, own.id), [own.id]);
  const { value, error, load } = useBoardRead(slug, get);
  if (error || !value) return <LoadState error={error} rows={2} onRetry={() => void load(true)} />;
  return <p className="mem-text">{value.text || "This file is empty."}</p>;
}

export function MemoryPage({ slug, boardName, onOpenTicket, onOpenHuddle }: {
  slug: string;
  boardName: string;
  onOpenTicket?: (id: string) => void;
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
}) {
  const memory = useBoardRead<MemoryView>(slug, api.memory);
  const changes = useBoardRead<MemoryChanges>(slug, api.learned);
  const view = memory.value;
  const loadMemory = memory.load, loadChanges = changes.load;
  const reload = useCallback(() => { void loadMemory(); void loadChanges(); }, [loadMemory, loadChanges]);
  useEffect(() => subscribe((e) => { if (e.type === "learned.updated" && (e.profile === slug || e.profile === null)) reload(); }), [slug, reload]);

  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [topics, setTopics] = useState<ReadonlySet<string>>(new Set());
  const [all, setAll] = useState(false);
  const [side, setSide] = useState<Side>("board");
  /** The line to show and put the keyboard on, once the page has it. */
  const [go, setGo] = useState<MemoryLine | null>(null);
  const [sheet, setSheet] = useState<MemoryLine | "new" | null>(null);
  const page = useRef<HTMLDivElement>(null);
  usePageScroll(page, JSON.stringify([slug, side]));
  const find = q.trim();

  /** Opens the side a line is on, so a change never leaves the user where it isn't. */
  const reveal = (l: MemoryLine) => {
    setSide(l.scope);
    if (!(l.kind === "rule" ? inMemory(find, l.text) : inMemory(find, l.title, l.text, l.topic))) setQ("");
    setGo(l);
  };
  // Opens "Show all" or the topic it is under first, then goes to it. Waits for the answer that has it as saved: a rule
  // has another id once its words change, and a fact may change topic.
  useEffect(() => {
    if (!go || !view) return;
    const l = go.kind === "rule" ? view.rules.find((r) => r.scope === go.scope && r.text === go.text)
      : view.facts.find((f) => f.scope === go.scope && f.topic === go.topic && (f.id === go.id || f.text === go.text));
    if (!l) return;
    const row = [...(page.current?.querySelectorAll<HTMLElement>("[data-line]") ?? [])].find((r) => r.dataset.line === l.id);
    if (row) {
      row.querySelector<HTMLElement>("button")?.focus();
      setGo(null);
    } else if (l.kind === "rule") setAll(true);
    else setTopics((t) => new Set(t).add(topicKey(l.scope, l.topic)));
  }, [go, view, side, q, all, topics]);

  const undo = (id: string | null, was?: MemoryLine) => id ? { label: "Undo", run: () => {
    void api.undoLearned(slug, id).then(() => { if (was) reveal(was); reload(); }, (e) => toast((e as Error).message, { tone: "error" }));
  } } : undefined;
  /** After Undo or Redo in the list of changes: says where a line went when that side isn't the open one. */
  const undone = async () => {
    void loadChanges();
    try {
      const now = await api.memory(slug);
      memory.put(now);
      const away = view ? landed(view, now).filter((l) => l.scope !== side) : [];
      if (!away.length) return;
      const [first] = away;
      const where = first.scope === "all" ? "for all boards now" : "on this board now";
      toast(away.length === 1 ? `“${first.kind === "fact" ? first.title : first.text}” is ${where}.` : `${away.length} lines are ${where}.`, { action: { label: "Show", run: () => reveal(first) } });
    } catch {
      void loadMemory();
    }
  };
  const saved = (was: MemoryLine | null, line: MemoryLine) => {
    const word = was ? "Saved" : "Added";
    setSheet(null);
    if (was) setOpen((o) => (o === was.id ? line.id : o));
    reveal(line);
    reload();
    const moved = line.moved ?? [];
    toast(moved.length ? `${word}. To make room, “${moved[0]}” is a fact now.` : word, { action: undo(line.changeId ?? null, was ?? undefined) });
  };
  const forget = async (l: MemoryLine) => {
    try {
      const gone = await api.forgetMemory(slug, l.id);
      // The keyboard goes to the line that takes this one's place, else to Add.
      const rows = [...(page.current?.querySelectorAll<HTMLElement>("[data-line]") ?? [])];
      const at = rows.findIndex((r) => r.dataset.line === l.id);
      const next = rows[at + 1] ?? rows[at - 1];
      (next?.querySelector<HTMLElement>("button") ?? page.current?.querySelector<HTMLElement>("[data-add]"))?.focus({ preventScroll: true });
      setOpen(null);
      reload();
      toast("Forgotten", { action: undo(gone.changeId ?? null, l) });
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    }
  };
  const toggle = (id: string) => { setGo(null); setOpen((o) => (o === id ? null : id)); };
  const actions = (l: MemoryLine) => (
    <div className="mem-acts">
      <button type="button" className="btn" onClick={() => setSheet(l)}>Edit</button>
      {l.source.ticket && onOpenTicket && <button type="button" className="btn" onClick={() => onOpenTicket(l.source.ticket!)}>Open the ticket</button>}
      <button type="button" className="btn danger-text" onClick={() => void forget(l)}>Forget</button>
    </div>
  );

  const rules = (view?.rules ?? []).filter((r) => inMemory(find, r.text));
  const facts = (view?.facts ?? []).filter((f) => inMemory(find, f.title, f.text, f.topic));
  const own = (view?.claude ?? []).filter((o) => inMemory(find, o.title, o.about));
  // A search shows both sides, each under its name.
  const sides = SIDES.filter(([id]) => find || id === side).map(([id, name]) => {
    const mine = rules.filter((r) => r.scope === id);
    return { id, name, rules: mine, shown: all || find ? mine : mine.slice(0, FIRST), facts: facts.filter((f) => f.scope === id), own: id === "board" ? own : [] };
  });
  const total = (id: Side) => rules.filter((r) => r.scope === id).length + facts.filter((f) => f.scope === id).length + (id === "board" ? own.length : 0);
  const sum = (n: (s: (typeof sides)[number]) => number) => sides.reduce((a, s) => a + n(s), 0);
  const pin = (name: string) => find && <h3 className="mem-pin">{name}</h3>;
  const nothing = (empty: string) => <p className="tp-quiet">{find ? "Nothing found." : empty}</p>;
  const group = (key: string, name: string, count: number, rows: () => ReactNode) => {
    const on = !!find || topics.has(key);
    return (
      <div key={key} className="mem-group">
        <button type="button" className="mem-line-b mem-g" aria-expanded={on} onClick={() => setTopics((t) => { const n = new Set(t); if (!n.delete(key)) n.add(key); return n; })}>
          <span>{name} <span className="tp-muted">{count}</span></span><ChevronRightIcon size={16} />
        </button>
        {on && rows()}
      </div>
    );
  };
  return (
    <div className="mem">
      <div className="tp-single"><div className="tp-wide mem-page" ref={page}>
        <div className="mem-tools">
          <input className="tp-field" type="search" value={q} onChange={(e) => { setGo(null); setQ(e.target.value); }} placeholder="Find a rule or fact" aria-label="Find a rule or fact"
            onKeyDown={(e) => { if (e.key === "Escape" && q) { e.stopPropagation(); setQ(""); } }} />
          <button type="button" className="btn primary" data-add onClick={() => setSheet("new")} disabled={!view}><PlusIcon size={16} /> Add</button>
        </div>
        {/* A search looks on both sides, so its count stands in the switch's place. */}
        <p className={view && find ? "tp-muted" : "sr-only"} role="status">{view && find ? foundText(total("board"), total("all")) : ""}</p>
        {(memory.error || !view) && <LoadState className="tm-loading" error={memory.error} rows={4} onRetry={() => void memory.load(true)} />}
        {view && !find && (
          <div className="mem-sides" role="group" aria-label="Whose memory">
            {SIDES.map(([id, name]) => {
              const Icon = id === "all" ? GlobeIcon : BoardIcon;
              return (
                <button key={id} type="button" className={`bw-opt mem-side${side === id ? " on" : ""}`} aria-pressed={side === id} onClick={() => { setGo(null); setSide(id); }}>
                  <span className={`mem-side-ic${id === "all" ? " all" : ""}`}><Icon size={16} /></span>
                  <span className="mem-side-t">
                    <b>{name}</b>{" "}
                    <small><span className="mem-side-say">{id === "all" ? "Every teammate on every board gets these. " : `Only teammates on ${boardName} get these. `}</span><span className="mem-side-n">{countText(view.rules.filter((r) => r.scope === id).length, "rule")}, {countText(view.facts.filter((f) => f.scope === id).length, "fact")}</span></small>
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {view && (!find || rules.length + facts.length + own.length > 0) && (
          <div className="mem-cols">
            <section aria-label="Rules">
              <h2 className="mem-h">Rules <span className="tp-muted">{sum((s) => s.rules.length)}</span></h2>
              <p className="tp-muted">In the prompt in full</p>
              <div className="tp-box">
                {!sum((s) => s.rules.length) && nothing(EMPTY[side].rules)}
                {sides.map((s) => s.rules.length > 0 && (
                  <div key={s.id} className="mem-part">
                    {pin(s.name)}
                    {s.shown.map((r: MemoryRule) => (
                      <div key={r.id} className="mem-item">
                        <Row id={r.id} title={r.text} small={[sourceText(r), r.withUser && WITH_YOU].filter(Boolean).join(", ")} open={open === r.id} onToggle={() => toggle(r.id)}>{actions(r)}</Row>
                      </div>
                    ))}
                    {s.rules.length > s.shown.length && <div className="mem-item"><button type="button" className="mem-line-b mem-all" onClick={() => setGo(s.rules[FIRST])}>Show all {s.rules.length}</button></div>}
                  </div>
                ))}
              </div>
            </section>
            <section aria-label="Facts">
              <h2 className="mem-h">Facts <span className="tp-muted">{sum((s) => s.facts.length + (find ? s.own.length : 0))}</span></h2>
              <p className="tp-muted">Only titles in the prompt, opened when needed</p>
              <div className="tp-box">
                {!sum((s) => s.facts.length + s.own.length) && nothing(EMPTY[side].facts)}
                {sides.map((s) => s.facts.length + s.own.length > 0 && (
                  <div key={s.id} className="mem-part">
                    {pin(s.name)}
                    {byTopic(s.facts).map(([topic, list]) => group(topicKey(s.id, topic), topic, list.length, () => list.map((f: MemoryFact) => (
                      <Row key={f.id} id={f.id} title={f.title} small={[sourceText(f), openedText(f.opened)].join(", ")} open={open === f.id} onToggle={() => toggle(f.id)}>
                        {f.text.replace(/\.$/, "") !== f.title && <p className="mem-text">{f.text}</p>}
                        {actions(f)}
                      </Row>
                    ))))}
                    {s.own.length > 0 && group("claude", "From Claude’s own memory", s.own.length, () => s.own.map((o) => (
                      <Row key={o.id} id={o.id} title={o.title} small="" open={open === o.id} onToggle={() => toggle(o.id)}>
                        <OwnText slug={slug} own={o} />
                      </Row>
                    )))}
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}
        {!find && (view || changes.value) && <CleanUp slug={slug} changes={changes} onChanged={() => void undone()} onOpenTicket={onOpenTicket} onOpenHuddle={onOpenHuddle} />}
      </div></div>
      {sheet && view && <LineSheet slug={slug} line={sheet === "new" ? null : sheet} scope={side} view={view} onClose={() => setSheet(null)} onSaved={(l) => saved(sheet === "new" ? null : sheet, l)} />}
    </div>
  );
}
