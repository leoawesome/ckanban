// The Memory tab: what every teammate knows (this board's lines, then the ones for all boards) and what only one
// teammate knows, each line with where it came from and the mark "only when you're there"; add, edit and forget (with
// Undo). Under them the recent changes the board made on its own (LearnedPane: Undo, Save, Drop). The same list of
// lines, for one teammate, is MemorySheet (a teammate's page opens it).
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type LearnedView, type MemoryLine, type MemoryView, type Teammate } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { FormError, LoadState } from "../../components/formParts";
import { ChevronRightIcon, CloseIcon, PlusIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { LearnedPane } from "../settings/Learned";
import { plural, shortDate, sourceText, teamOrder } from "./teamPageText";
import { Line } from "./TeammatePage";

/** Shared lines shown before "N more". */
const FIRST_LINES = 6;
export const EVERYONE = "_all";

/** "From a meeting · 15 Nov · All boards". */
const lineSource = (l: MemoryLine) => [sourceText(l.source), l.date && shortDate(l.date), l.scope === "all" ? "All boards" : "This board"].filter(Boolean).join(" · ");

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

function MemoryStatus({ error, retry, ready, children, personal }: {
  error: string | null; retry: () => void; ready: boolean; children: React.ReactNode; personal?: boolean;
}) {
  const anchor = useRef<HTMLHeadingElement>(null);
  const Heading = personal ? "p" : "h4";
  return <>
    <Heading className={personal ? "tp-sub" : "tp-h"} ref={anchor} tabIndex={-1}>{children}</Heading>
    {(error || !ready) && <LoadState className="tm-loading" error={error} rows={2} onRetry={() => {
      anchor.current?.focus();
      retry();
    }} />}
  </>;
}

/** The lines of one memory (`_all` or a teammate), each opening its edit sheet, and Add. */
export function MemoryLines({ slug, name, view, onChanged, onOpenTicket, limit }: {
  slug: string;
  name: string;
  view: MemoryView;
  onChanged: () => void;
  onOpenTicket?: (id: string) => void;
  /** Show this many, then "N more". */
  limit?: number;
}) {
  const [open, setOpen] = useState<MemoryLine | "new" | null>(null);
  const [all, setAll] = useState(false);
  const lines = limit && !all ? view.lines.slice(0, limit) : view.lines;
  const forget = async (l: MemoryLine) => {
    try {
      const gone = await api.forgetMemory(slug, name, l.id);
      onChanged();
      toast("Forgotten", { action: { label: "Undo", run: () => { void api.addMemory(slug, name, gone).then(onChanged, (e) => toast((e as Error).message, { tone: "error" })); } } });
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    }
  };
  return (
    <div className="tp-mem-lines">
      {!view.lines.length && <p className="tp-quiet">Nothing yet. Lines come from your corrections and from meetings, or add one.</p>}
      {lines.map((l) => (
        <div key={l.id} className={`tp-mline${view.lines.indexOf(l) >= view.cap ? " past" : ""}`}>
          <button type="button" className="tp-mline-main" onClick={() => setOpen(l)} aria-label={`Edit: ${l.text}`}>
            <span className="tp-mline-t">{l.text}</span>
            <small>{lineSource(l)}{l.withUser && <span className="dk-tag">Only when you're there</span>}</small>
          </button>
          {l.source.ticket && onOpenTicket && <button type="button" className="tp-link tp-mline-src" onClick={() => onOpenTicket(l.source.ticket!)}>Open the ticket</button>}
          <button type="button" className="icon-btn tp-forget" onClick={() => void forget(l)} aria-label={`Forget: ${l.text}`} title="Forget this"><CloseIcon size={16} /></button>
        </div>
      ))}
      {limit && !all && view.lines.length > limit && (
        <Line title={<span className="tp-muted">{view.lines.length - limit} more</span>} onClick={() => setAll(true)} />
      )}
      <div className="tp-act"><button type="button" className="btn" onClick={() => setOpen("new")}><PlusIcon size={16} /> Add a line</button></div>
      {open && <LineSheet slug={slug} name={name} line={open === "new" ? null : open} maxLength={view.maxLength} onClose={() => setOpen(null)}
        onSaved={() => { setOpen(null); onChanged(); }} onForget={open !== "new" ? () => { const l = open; setOpen(null); void forget(l); } : undefined} />}
    </div>
  );
}

/** Add or edit one line: its words, "only when you're there", and for a new one which boards. */
function LineSheet({ slug, name, line, maxLength, onClose, onSaved, onForget }: {
  slug: string; name: string; line: MemoryLine | null; maxLength: number; onClose: () => void; onSaved: () => void; onForget?: () => void;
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
      {line && <p className="tp-sub">{lineSource(line)}</p>}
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
        {onForget && <button type="button" className="btn ghost danger-text" onClick={onForget} disabled={busy}>Forget it</button>}
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
      </div>
    </Modal>
  );
}

/** What only one teammate learned, from its page or the Memory tab. */
export function MemorySheet({ slug, name, onClose, onChanged, onOpenTicket }: { slug: string; name: string; onClose: () => void; onChanged?: () => void; onOpenTicket?: (id: string) => void }) {
  const { view, error, load } = useMemory(slug, name);
  const n = view?.lines.length ?? 0;
  // Keep the sheet mounted so Back restores the exact correction and scroll position.
  const [returnHash, setReturnHash] = useState<string | null>(null);
  useEffect(() => {
    if (returnHash === null) return;
    const restore = () => {
      if (location.hash === returnHash) setReturnHash(null);
    };
    window.addEventListener("hashchange", restore);
    return () => window.removeEventListener("hashchange", restore);
  }, [returnHash]);
  const openSource = onOpenTicket && ((id: string) => {
    const from = location.hash;
    onOpenTicket(id);
    if (location.hash !== from) setReturnHash(from);
    else onClose();
  });
  return (
    <Modal covered={returnHash !== null} title={view ? (n ? `@${name} learned ${plural(n, "thing")}` : `@${name} learned nothing yet`) : `What @${name} learned`} onClose={onClose} className="tp-sheet">
      <MemoryStatus personal ready={!!view} error={error} retry={() => void load(true)}>
        Only @{name} gets these. They come from your corrections and from meetings.
      </MemoryStatus>
      {view && <MemoryLines key={JSON.stringify([slug, name])} slug={slug} name={name} view={view} onChanged={() => { void load(); onChanged?.(); }} onOpenTicket={openSource} />}
    </Modal>
  );
}

/** The tab. */
export function MemoryTab({ slug, mates, ownersError, retryOwners, memory, learned, onChanged, onLearnedChanged, onOpenTicket, onOpenHuddle, onError }: {
  slug: string;
  mates: Teammate[] | null;
  ownersError: string | null;
  retryOwners: () => void;
  memory: ReturnType<typeof useMemory>;
  learned: LearnedView | null;
  onChanged: () => void;
  onLearnedChanged: () => void;
  onOpenTicket?: (id: string) => void;
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
  onError: (m: string) => void;
}) {
  const saved = useSavedAvatars();
  const [mate, setMate] = useState<string | null>(null);
  const { view, error, load } = memory;
  const own = teamOrder(mates ?? []).filter((m) => m.learned > 0);
  return (
    <div className="tp-mem">
      <MemoryStatus ready={!!view} error={error} retry={() => void load(true)}>
        Every teammate knows{view ? `, ${view.lines.length}` : ""}
      </MemoryStatus>
      {view && <MemoryLines slug={slug} name={EVERYONE} view={view} onChanged={onChanged} onOpenTicket={onOpenTicket} limit={FIRST_LINES} />}

      <MemoryStatus ready={!!mates} error={ownersError} retry={retryOwners}>
        Only one teammate knows
      </MemoryStatus>
      {own.length ? own.map((m) => (
        <button key={m.name} type="button" className="tp-ln" onClick={() => setMate(m.name)}>
          <DeskFace mate={deskMate(m.name, { ai: m.runsOn.ai, saved })} size={28} ai={false} still />
          <span className="tp-ln-n"><span className="tp-ln-t">@{m.name}</span><small>{plural(m.learned, "thing")}</small></span>
          <ChevronRightIcon size={16} />
        </button>
      )) : mates && !ownersError && <p className="tp-quiet">Nobody has learned something of their own yet.</p>}

      <h4 className="tp-h">Recent changes{learned?.newCount ? <span className="tab-count">{learned.newCount} new</span> : null}</h4>
      <LearnedPane slug={slug} view={learned} onChanged={onLearnedChanged} onError={onError} onOpenTicket={onOpenTicket} onOpenHuddle={onOpenHuddle} />
      {mate && <MemorySheet slug={slug} name={mate} onClose={() => setMate(null)} onChanged={onChanged} onOpenTicket={onOpenTicket} />}
    </div>
  );
}
