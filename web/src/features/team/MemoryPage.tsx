// The Memory page: one memory for every teammate. A search and Add on top, then the rules (in the prompt in full) and the
// facts by topic (only their titles are), side by side on desktop, and under them the clean-up with every change
// (CleanUp.tsx). Claude's own memory of the project is the last group of facts, to read only.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, subscribe, type MemoryChanges, type MemoryFact, type MemoryLine, type MemoryOwn, type MemoryRule, type MemoryView } from "../../lib/api";
import { usePhone } from "../../hooks/usePhone";
import { LoadState } from "../../components/formParts";
import { ChevronRightIcon, PlusIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { CleanUp } from "./CleanUp";
import { LineSheet } from "./LineSheet";
import { byTopic, inMemory, openedText, sourceText, WITH_YOU } from "./memoryText";

/** The rules a phone shows before "Show all". */
const FIRST = 5;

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

export function MemoryPage({ slug, onOpenTicket, onOpenHuddle }: {
  slug: string;
  onOpenTicket?: (id: string) => void;
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
}) {
  const phone = usePhone();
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
  const [sheet, setSheet] = useState<MemoryLine | "new" | null>(null);
  const page = useRef<HTMLDivElement>(null);
  const find = q.trim();

  const undo = (id: string | null) => id ? { label: "Undo", run: () => { void api.undoLearned(slug, id).then(reload, (e) => toast((e as Error).message, { tone: "error" })); } } : undefined;
  const saved = (word: string, line: MemoryLine) => {
    setSheet(null);
    reload();
    const moved = line.moved ?? [];
    toast(moved.length ? `${word}. To make room, “${moved[0]}” is a fact now.` : word, { action: undo(line.changeId ?? null) });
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
      toast("Forgotten", { action: undo(gone.changeId ?? null) });
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    }
  };
  const toggle = (id: string) => setOpen((o) => (o === id ? null : id));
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
  const shown = phone && !all && !find ? rules.slice(0, FIRST) : rules;
  const nothing = (empty: string) => <p className="tp-quiet">{find ? "Nothing found." : empty}</p>;
  const group = (name: string, count: number, rows: () => ReactNode) => {
    const on = !!find || topics.has(name);
    return (
      <div key={name} className="mem-group">
        <button type="button" className="mem-line-b mem-g" aria-expanded={on} onClick={() => setTopics((t) => { const n = new Set(t); if (!n.delete(name)) n.add(name); return n; })}>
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
          <input className="tp-field" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a rule or fact" aria-label="Find a rule or fact"
            onKeyDown={(e) => { if (e.key === "Escape" && q) { e.stopPropagation(); setQ(""); } }} />
          <button type="button" className="btn primary" data-add onClick={() => setSheet("new")} disabled={!view}><PlusIcon size={16} /> Add</button>
        </div>
        <p className="sr-only" role="status">{view && find ? `${rules.length + facts.length + own.length} found` : ""}</p>
        {(memory.error || !view) && <LoadState className="tm-loading" error={memory.error} rows={4} onRetry={() => void memory.load(true)} />}
        {view && (
          <div className="mem-cols">
            <section aria-label="Rules">
              <h2 className="mem-h">Rules <span className="tp-muted">{rules.length}</span></h2>
              <p className="tp-muted">In the prompt in full</p>
              <div className="tp-box">
                {!rules.length && nothing("No rules yet. They come from your corrections, or add one.")}
                {shown.map((r: MemoryRule, i) => (
                  <div key={r.id} className="mem-item">
                    {r.scope !== shown[i - 1]?.scope && <h3 className="mem-pin">{r.scope === "all" ? "All boards" : "This board"}</h3>}
                    <Row id={r.id} title={r.text} small={[sourceText(r), r.withUser && WITH_YOU].filter(Boolean).join(", ")} open={open === r.id} onToggle={() => toggle(r.id)}>{actions(r)}</Row>
                  </div>
                ))}
                {rules.length > shown.length && <div className="mem-item"><button type="button" className="mem-line-b mem-all" onClick={() => setAll(true)}>Show all {rules.length}</button></div>}
              </div>
            </section>
            <section aria-label="Facts">
              <h2 className="mem-h">Facts <span className="tp-muted">{facts.length + own.length}</span></h2>
              <p className="tp-muted">Only titles in the prompt, opened when needed</p>
              <div className="tp-box">
                {!facts.length && !own.length && nothing("No facts yet. Add what is true about the project, like a price or an address.")}
                {byTopic(facts).map(([topic, list]) => group(topic, list.length, () => list.map((f: MemoryFact) => (
                  <Row key={f.id} id={f.id} title={f.title} small={[sourceText(f), f.scope === "all" && "all boards", openedText(f.opened)].filter(Boolean).join(", ")} open={open === f.id} onToggle={() => toggle(f.id)}>
                    {f.text.replace(/\.$/, "") !== f.title && <p className="mem-text">{f.text}</p>}
                    {actions(f)}
                  </Row>
                ))))}
                {own.length > 0 && group("From Claude’s own memory", own.length, () => own.map((o) => (
                  <Row key={o.id} id={o.id} title={o.title} small="" open={open === o.id} onToggle={() => toggle(o.id)}>
                    <OwnText slug={slug} own={o} />
                  </Row>
                )))}
              </div>
            </section>
          </div>
        )}
        {!find && (view || changes.value) && <CleanUp slug={slug} changes={changes} onChanged={reload} onOpenTicket={onOpenTicket} onOpenHuddle={onOpenHuddle} />}
      </div></div>
      {sheet && view && <LineSheet slug={slug} line={sheet === "new" ? null : sheet} view={view} onClose={() => setSheet(null)} onSaved={(l) => saved(sheet === "new" ? "Added" : "Saved", l)} />}
    </div>
  );
}
