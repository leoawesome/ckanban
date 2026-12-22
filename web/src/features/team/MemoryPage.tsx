// The Memory page: one column with a row of buttons on top. Every teammate (the lines all of them get: this board's, then
// the ones for all boards), one button per teammate (what only it knows), Recent changes and Seen once (Learned.tsx).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api, subscribe, type LearnedView, type MemoryLine, type MemoryView, type Teammate } from "../../lib/api";
import { useEdgeFade } from "../../hooks/useEdgeFade";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { useTeammates } from "../../hooks/useTeammates";
import { usePhone } from "../../hooks/usePhone";
import { Modal } from "../../components/Modal";
import { FormError, LoadState } from "../../components/formParts";
import { PlusIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { Notes } from "./BotProfile";
import { homePath, post, type Home, type Page } from "./botHome";
import { RecentChanges, SeenOnce } from "./Learned";
import { plural, shortDate, sourceText, teamOrder } from "./teamPageText";

export const EVERYONE = "_all";

/** What the page shows: everyone's lines, one teammate's own ("@" and its name), the recent changes, or what was seen once. */
export type MemoryAt = "all" | "new" | "once" | `@${string}`;

/** "From a meeting · 15 Nov". */
const lineSource = (l: MemoryLine) => [sourceText(l.source), l.date && shortDate(l.date)].filter(Boolean).join(" · ");

/** Background refreshes keep the last rows and error until a successful read. */
export function useMemory(slug: string, name?: string, active = true) {
  const [result, setResult] = useState<{ slug: string; name?: string; view: MemoryView | null; error: string | null }>();
  const latest = useRef(0);
  const currentLoad = useRef<((retry?: boolean) => Promise<void>) | null>(null);
  const load = useCallback(async (retry = false) => {
    // An Undo callback can outlive the board or personal sheet that created it.
    if (currentLoad.current !== load) return;
    const request = ++latest.current;
    if (retry) setResult(old => old && { ...old, error: null });
    try {
      const view = await (name === undefined ? api.memory(slug) : api.teammateMemory(slug, name));
      if (!Array.isArray(view?.lines)) throw new Error("Lessons unavailable.");
      if (request === latest.current) setResult({ slug, name, view, error: null });
    } catch (e) {
      if (request !== latest.current) return;
      const error = (e instanceof Error && e.message) || "Lessons unavailable.";
      setResult(old => ({ slug, name, error, view: old?.slug === slug && old.name === name ? old.view : null }));
    }
  }, [slug, name]);
  useEffect(() => {
    currentLoad.current = load;
    if (active) void load();
    return () => { currentLoad.current = null; latest.current++; };
  }, [load, active]);
  const current = result?.slug === slug && result.name === name ? result : null;
  return { view: current?.view ?? null, error: current?.error ?? null, load };
}

/** A view's title, a line under it, and its main action. */
function Head({ title, sub, face, children }: { title: string; sub: ReactNode; face?: ReactNode; children?: ReactNode }) {
  return (
    <div className="tp-hd">
      {face}
      <div className="tp-grow"><h2 className="tp-title" tabIndex={-1}>{title}</h2>{sub && <p className="tp-muted">{sub}</p>}</div>
      {children && <div className="tp-acts">{children}</div>}
    </div>
  );
}

/**
 * The lines of one memory (`_all` or a teammate), under This board and All boards, with Find and Add a line. A line folds
 * to two rows; a click shows all of it with Edit, Open the ticket and Forget.
 */
export function MemoryLines({ slug, name, title, face, view, error, retry, onChanged, onOpenTicket }: {
  slug: string;
  name: string;
  title: string;
  face?: ReactNode;
  view: MemoryView | null;
  error: string | null;
  retry: () => void;
  onChanged: () => void;
  onOpenTicket?: (id: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [sheet, setSheet] = useState<MemoryLine | "new" | null>(null);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const all = view?.lines ?? [];
  const find = q.trim().toLowerCase();
  const forget = async (l: MemoryLine) => {
    try {
      const gone = await api.forgetMemory(slug, name, l.id);
      // The keyboard goes to the line that takes this one's place, else to Add a line.
      const rows = [...(box.current?.querySelectorAll<HTMLElement>("[data-line]") ?? [])];
      const at = rows.findIndex((r) => r.dataset.line === l.id);
      const next = rows[at + 1] ?? rows[at - 1];
      (next?.querySelector<HTMLElement>("button") ?? box.current?.querySelector<HTMLElement>("[data-add]"))?.focus({ preventScroll: true });
      setOpen(null);
      onChanged();
      toast("Forgotten", { action: { label: "Undo", run: () => { void api.addMemory(slug, name, gone).then(onChanged, (e) => toast((e as Error).message, { tone: "error" })); } } });
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    }
  };
  const groups = (["board", "all"] as const).map((scope) => {
    const lines = all.filter((l) => (l.scope === "all") === (scope === "all"));
    // The limit counts each group on its own (rust team/memory.rs): only its first `cap` lines reach a teammate.
    return { scope, label: scope === "all" ? "All boards" : "This board", rows: lines.map((l, i) => ({ l, past: !!view && i >= view.cap })).filter(({ l }) => l.text.toLowerCase().includes(find)) };
  }).filter((g) => g.rows.length);
  const everyone = name === EVERYONE;
  const from = everyone ? "from your corrections and from meetings" : "from your corrections and from meetings. The other teammates don’t get them";
  return (
    <div className="mem-view" ref={box}>
      <Head title={title} face={face} sub={view ? `${plural(all.length, "line")}, ${from}` : error ? null : "Loading…"}>
        <button type="button" className="btn primary" data-add onClick={() => setSheet("new")} disabled={!view}><PlusIcon size={16} /> Add a line</button>
      </Head>
      {(error || !view) && <LoadState className="tm-loading" error={error} rows={3} onRetry={retry} />}
      {all.length > 0 && (
        <input className="tp-field mem-find" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a line" aria-label="Find a line"
          onKeyDown={(e) => { if (e.key === "Escape" && q) { e.stopPropagation(); setQ(""); } }} />
      )}
      {view && !all.length && <p className="tp-quiet">Nothing yet. Lines come from your corrections and from meetings, or add one.</p>}
      <p className={all.length > 0 && find && !groups.length ? "tp-quiet" : "sr-only"} role="status">
        {all.length > 0 && find ? (groups.length ? `${plural(groups.reduce((n, g) => n + g.rows.length, 0), "line")} found` : `No line matches “${q.trim()}”.`) : ""}
      </p>
      {groups.map((g) => (
        <section key={g.scope} className="tp-sec" aria-label={g.label}>
          <div className="tp-sec-h"><h3>{g.label}</h3></div>
          <div className="tp-box">
            {g.rows.map(({ l, past }) => {
              const on = open === l.id;
              return (
                <div key={l.id} data-line={l.id} className={`mem-line${on ? " open" : ""}${past ? " past" : ""}`}>
                  <button type="button" className="mem-line-b" aria-expanded={on} onClick={() => setOpen(on ? null : l.id)}>
                    <span className={`mem-t${on ? "" : " tp-clamp2"}`}>{l.text}</span>
                    <small>{lineSource(l)}{l.withUser && <span className="dk-tag">Only when you’re there</span>}{past && <span className="dk-tag">Past the limit of {view!.cap}, not used</span>}</small>
                  </button>
                  {on && (
                    <div className="mem-acts">
                      <button type="button" className="btn" onClick={() => setSheet(l)}>Edit</button>
                      {l.source.ticket && onOpenTicket && <button type="button" className="btn" onClick={() => onOpenTicket(l.source.ticket!)}>Open the ticket</button>}
                      <button type="button" className="btn danger-text" onClick={() => void forget(l)}>Forget</button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ))}
      {sheet && view && <LineSheet slug={slug} name={name} line={sheet === "new" ? null : sheet} maxLength={view.maxLength} onClose={() => setSheet(null)}
        onSaved={() => { setSheet(null); onChanged(); }} />}
    </div>
  );
}

/** Add or edit one line: its words, "only when you're there", and for a new one which boards. */
function LineSheet({ slug, name, line, maxLength, onClose, onSaved }: {
  slug: string; name: string; line: MemoryLine | null; maxLength: number; onClose: () => void; onSaved: () => void;
}) {
  const [text, setText] = useState(line?.text ?? "");
  const [withUser, setWithUser] = useState(line?.withUser ?? false);
  const [scope, setScope] = useState<"board" | "all">(line?.scope ?? "board");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const changed = text.trim() !== (line?.text ?? "") || withUser !== (line?.withUser ?? false) || (!line && scope !== "board");
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      if (line) await api.editMemory(slug, name, line.id, { ...(text.trim() !== line.text ? { text: text.trim() } : {}), withUser });
      else await api.addMemory(slug, name, { text: text.trim(), scope, withUser });
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  const who = name === EVERYONE ? "every teammate" : `@${name}`;
  return (
    <Modal title={line ? "Edit what it knows" : `Add to what ${who} knows`} onClose={onClose} className="tp-sheet" guard={changed && !busy} guardKind="changes">
      {line && <p className="tp-sub">{lineSource(line)} · {line.scope === "all" ? "All boards" : "This board"}</p>}
      <label className="tp-lab" htmlFor="tp-line">The line</label>
      <textarea id="tp-line" className="tp-field" rows={4} value={text} maxLength={maxLength} onChange={(e) => setText(e.target.value)}
        placeholder="One rule in plain words, e.g. Run the tests before saying done." autoFocus />
      <p className="tp-hint">{text.length} of {maxLength} characters. Longer lines are refused, never cut.</p>
      <label className="tp-check"><input type="checkbox" checked={withUser} onChange={(e) => setWithUser(e.target.checked)} /> Only when you're there <small>(runs you talk to; meetings and tasks on their own don't get it)</small></label>
      {!line && (
        <div className="segmented tp-scope" role="radiogroup" aria-label="Which boards">
          {([["board", "This board"], ["all", "All boards"]] as const).map(([v, l]) => (
            <button key={v} type="button" role="radio" aria-checked={scope === v} className={scope === v ? "on" : undefined} onClick={() => setScope(v)}>{l}</button>
          ))}
        </div>
      )}
      <FormError>{err}</FormError>
      <div className="tp-foot">
        <button type="button" className="btn primary" onClick={save} disabled={busy || !text.trim() || !changed}>{busy ? "Saving…" : line ? "Save" : "Add"}</button>
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
      </div>
    </Modal>
  );
}

/** What only one older-kind teammate learned: its own lines. */
export function MateLines({ slug, name, face, onChanged, onOpenTicket }: { slug: string; name: string; face?: ReactNode; onChanged?: () => void; onOpenTicket?: (id: string) => void }) {
  const { view, error, load } = useMemory(slug, name);
  return <MemoryLines key={JSON.stringify([slug, name])} slug={slug} name={name} title={`Only @${name} knows`} face={face} view={view} error={error} retry={() => void load(true)}
    onChanged={() => { void load(); onChanged?.(); }} onOpenTicket={onOpenTicket} />;
}

/** What only one teammate knows: its note for all boards and the one for this board. Read again only after a save here, so a draft is never replaced. */
function MateNotes({ slug, id, handle, face, onDirty }: { slug: string; id: string; handle: string; face: ReactNode; onDirty: (v: boolean) => void }) {
  const path = homePath(slug, id);
  const [home, setHome] = useState<Home | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const root = useRef<HTMLDivElement>(null);
  /** The page just saved: its Edit takes the keyboard once the new text is in. */
  const back = useRef<Page | null>(null);
  const load = useCallback(async () => {
    const n = ++latest.current;
    setError(null);
    try {
      const h = await post<Home>(path);
      if (n === latest.current) setHome(h);
    } catch (e) {
      if (n === latest.current) setError((e as Error).message);
    }
  }, [path]);
  useEffect(() => { void load(); return () => { latest.current++; }; }, [load]);
  useEffect(() => {
    if (back.current) root.current?.querySelector<HTMLElement>(`[data-page="${back.current}"] button`)?.focus({ preventScroll: true });
    back.current = null;
  }, [home]);
  const [drafts, setDrafts] = useState<Partial<Record<Page, boolean>>>({});
  const report = useCallback((page: Page, dirty: boolean) => setDrafts((d) => (!!d[page] === dirty ? d : { ...d, [page]: dirty })), []);
  const dirty = Object.values(drafts).some(Boolean);
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [onDirty, dirty]);
  return (
    <div className="mem-view" ref={root}>
      <Head title={`Only @${handle} knows`} sub="The other teammates don’t get this" face={face} />
      {(error || !home) && <LoadState className="tm-loading" error={error} rows={3} onRetry={() => void load()} />}
      {home && ([["memory", "On all boards"], ["boardMemory", "On this board only"]] as const).map(([page, label]) => (
        <section key={page} className="tp-sec" aria-label={label} data-page={page}>
          <div className="tp-sec-h"><h3>{label}</h3></div>
          <div className="tp-box mem-note">
            <Notes key={page + home.snapshot[page].revision} reading page={page} note={home.snapshot[page]} path={path} onDirty={report}
              saved={() => { back.current = page; toast("Saved", { tone: "ok" }); void load(); }} />
          </div>
        </section>
      ))}
    </div>
  );
}

export function MemoryPage({ slug, request, onPlace, onDirty, onOpenTicket, onOpenHuddle }: {
  slug: string;
  /** Show this view; `n` changes for each request. */
  request?: { at: MemoryAt; n: number } | null;
  /** Told which view shows, so coming Back to this page can show it again. */
  onPlace?: (at: MemoryAt) => void;
  onDirty?: (v: boolean) => void;
  onOpenTicket?: (id: string) => void;
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
}) {
  const phone = usePhone();
  const saved = useSavedAvatars();
  const [at, setAt] = useState<MemoryAt>(request?.at ?? "all");
  const [dirty, setDirty] = useState(false);
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false); }, [onDirty, dirty]);
  const ask = useDiscardAsk(dirty);
  const go = (to: MemoryAt) => { if (to !== at) ask.leave(() => { setDirty(false); setAt(to); }); };
  const asked = useRef(request?.n);
  useEffect(() => {
    if (!request || request.n === asked.current) return;
    asked.current = request.n;
    go(request.at);
  }, [request?.n]);
  const { mates: team, reload, error: teamError, retry } = useTeammates(slug);
  const mates = teamOrder(team?.teammates ?? []);
  const memory = useMemory(slug);
  const [learned, setLearned] = useState<LearnedView | null>(null);
  const [learnedError, setLearnedError] = useState<string | null>(null);
  const newest = useRef(0);
  const loadLearned = useCallback(async () => {
    const n = ++newest.current;
    try {
      const v = await api.learned(slug);
      if (n !== newest.current) return;
      setLearned(v);
      setLearnedError(null);
    } catch (e) {
      if (n === newest.current) setLearnedError((e as Error).message);
    }
  }, [slug]);
  const loadMemory = memory.load;
  useEffect(() => {
    void loadLearned();
    const off = subscribe((e) => {
      if (e.type === "learned.updated" && (e.profile === slug || e.profile === null)) { void loadLearned(); void loadMemory(); }
    });
    return () => { newest.current++; off(); };
  }, [slug, loadLearned, loadMemory]);

  const mate: Teammate | null = at.startsWith("@") ? mates.find((m) => `@${m.name}` === at) ?? null : null;
  // A teammate that left the board: back to what everyone knows.
  if (at.startsWith("@") && team && !mate) setAt("all");
  useEffect(() => { onPlace?.(at); }, [onPlace, at]);
  // Opening Recent changes counts them as seen: the number on Memory goes away.
  useEffect(() => {
    if (at === "new" && learned?.newCount) api.learnedSeen(slug).then(setLearned).catch(() => {});
  }, [slug, at, learned?.newCount]);

  // Many teammates: the row scrolls sideways, and the picked button is brought into view.
  const fade = useEdgeFade<HTMLDivElement>();
  const known = mates.length;
  useLayoutEffect(() => {
    const row = fade.ref.current, on = row?.querySelector<HTMLElement>("[aria-pressed=true]");
    if (!row || !on) return;
    const left = on.offsetLeft - row.offsetLeft;
    if (left < row.scrollLeft || left + on.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = left - (row.clientWidth - on.offsetWidth) / 2;
  }, [at, known]);

  const button = (id: MemoryAt, label: ReactNode) => (
    <button key={id} type="button" aria-pressed={at === id} onClick={() => go(id)}>{label}</button>
  );
  const changed = () => { void loadLearned(); void loadMemory(); };
  const face = mate && <DeskFace mate={deskMate(mate.name, { ai: mate.runsOn.ai, name: mate.label, saved })} size={phone ? 52 : 64} ai={false} still />;
  return (
    <div className="mem">
      <div className="tp-single"><div className="tp-in">
        <div className="mem-tabs" role="group" aria-label="Whose memory" {...fade}>
          {button("all", "Every teammate")}
          {mates.map((m) => button(`@${m.name}`, `@${m.handle ?? m.name}`))}
          {button("new", <>Recent changes{!!learned?.newCount && <span className="tab-count">{learned.newCount} new</span>}</>)}
          {button("once", "Seen once")}
        </div>
        {!team && teamError && <LoadState className="tm-loading" error={teamError} onRetry={retry} />}
        {at === "all" && <MemoryLines slug={slug} name={EVERYONE} title="Every teammate knows" view={memory.view} error={memory.error} retry={() => void loadMemory(true)} onChanged={() => void loadMemory()} onOpenTicket={onOpenTicket} />}
        {at.startsWith("@") && !mate && !teamError && <LoadState className="tm-loading" onRetry={retry} />}
        {mate && (mate.botId
          ? <MateNotes key={`${slug}/${mate.botId}`} slug={slug} id={mate.botId} handle={mate.handle ?? mate.name} face={face} onDirty={setDirty} />
          : <MateLines key={`${slug}/${mate.name}`} slug={slug} name={mate.name} face={face} onChanged={() => void reload()} onOpenTicket={onOpenTicket} />)}
        {(at === "new" || at === "once") && (
          <div className="mem-view">
            {at === "new"
              ? <Head title="Recent changes" sub="What the board saved or tidied on its own. It saves a lesson once the same thing comes up twice, or right away when you say “always” or “never”." />
              : <Head title="Seen once" sub="Not used yet. Saved when it comes up again." />}
            {(learnedError || !learned) && <LoadState className="tm-loading" error={learnedError} rows={4} onRetry={() => { setLearnedError(null); void loadLearned(); }} />}
            {learned && (at === "new"
              ? <RecentChanges slug={slug} view={learned} onChanged={changed} onOpenTicket={onOpenTicket} onOpenHuddle={onOpenHuddle} />
              : <SeenOnce slug={slug} view={learned} onChanged={changed} onOpenTicket={onOpenTicket} onOpenHuddle={onOpenHuddle} />)}
          </div>
        )}
      </div></div>
      {ask.dialog}
    </div>
  );
}
