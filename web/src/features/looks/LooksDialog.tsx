// The Looks list (mockup i-looks.html): Built in (Board, then the looks that ship with the app) and Yours (folders in
// the looks folder), each with Use or In use. A Modal: centred on a computer, a bottom sheet on a phone.
// Making looks (NewLookDialog.tsx, lookTicket.ts): New look, "Ask Claude to change it" on your own looks, "Make a copy
// to change" on built-in ones, rows for looks Claude is making (linked to their ticket), and the "New in this update"
// notice when the board's kit is newer than one of your looks.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Modal } from "../../components/Modal";
import { CopyIcon, PlusIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { copy, type Ticket } from "../../lib/api";
import { BOARD_LOOK, BUILTIN_LOOKS } from "./builtin";
import { KIT_VERSION } from "./kit";
import { BOARD, builtinKey, pickLook, userKey, type LookKey } from "./lookChoice";
import { addLook, listLooks, type LooksList } from "./looksApi";
import { lookIdFrom, lookOfTicket, newsFor, newsLine, type LookTicketKind } from "./lookTicket";
import { NewLookDialog, startLookTicket } from "./NewLookDialog";

interface Row {
  key: LookKey | null; name: string; description: string; thumb: "board" | "look"; problem: string | null;
  /** A user look's id (its folder), or a built-in look's id for "Make a copy to change". */
  id?: string; source?: "builtin" | "user";
  /** A look ticket still open for this look. */
  ticket?: { id: string; kind: LookTicketKind };
  /** Claude is making it: no folder yet. */
  making?: boolean;
}

/** A small picture of the look: the plain board as columns, any other look as a framed tile with its first letter. */
function Thumb({ kind, name, making }: { kind: Row["thumb"]; name: string; making?: boolean }) {
  return kind === "board"
    ? <span className="look-thumb board" aria-hidden><i /><i /><i /><i /></span>
    : <span className={`look-thumb${making ? " making" : ""}`} aria-hidden>{(name.trim()[0] ?? "?").toUpperCase()}</span>;
}

function LookRow({ row, inUse, onUse, onChange, onCopy, onOpenTicket }: {
  row: Row; inUse: boolean; onUse: (r: Row) => void; onChange: (r: Row) => void; onCopy: (r: Row) => void; onOpenTicket: (id: string) => void;
}) {
  const busyWords = row.making ? "Claude is making it" : row.ticket?.kind === "update" ? "Claude is adding what's new" : "Claude is changing it";
  return (
    <li className={`look-row${row.making ? " making" : ""}`}>
      <Thumb kind={row.thumb} name={row.name} making={row.making} />
      <span className="look-row-text">
        <b>{row.name}</b>
        {row.problem ? <small className="look-row-problem">{row.problem}</small> : row.description && !row.making && <small>{row.description}</small>}
        {row.ticket ? (
          <small className="look-row-busy">
            {busyWords}. <button type="button" className="link-btn small" onClick={() => onOpenTicket(row.ticket!.id)}>Open its ticket</button>
          </small>
        ) : row.source === "user" && row.id && !row.problem ? (
          <button type="button" className="link-btn small look-row-act" onClick={() => onChange(row)}>Ask Claude to change it</button>
        ) : row.source === "builtin" && row.id ? (
          <button type="button" className="link-btn small look-row-act" onClick={() => onCopy(row)}>Make a copy to change</button>
        ) : null}
      </span>
      {row.making ? null
        : inUse ? <span className="chip on look-in-use">In use</span>
        : row.key && !row.problem ? <button className="btn small" onClick={() => onUse(row)} aria-label={`Use ${row.name}`}>Use</button>
        : null}
    </li>
  );
}

/** The "New in this update" notice for one look written for an older kit. */
function UpdateNotice({ name, news, onAdd }: { name: string; news: { kit: number; text: string }[]; onAdd: () => void }) {
  return (
    <div className="banner info looks-update" role="status">
      <span>
        <b>New in this update</b>
        {news.map((n) => newsLine(n.text)).join(" ")} {name} keeps its look until you ask.
      </span>
      <button type="button" className="btn small" onClick={onAdd}>Add it to {name}</button>
    </div>
  );
}

/** The making-a-look state the dialog holds: which form is open. */
type Form = { kind: "make"; id: string } | { kind: "change"; id: string; name: string } | null;

export function LooksDialog({ current, onClose, board, tickets, onOpenTicket, top, actions }: {
  /** The look in use on this device. */
  current: LookKey;
  onClose: () => void;
  /** The board in view (look tickets start there) and the tickets the page holds (open look tickets show as rows). */
  board?: string;
  tickets?: Ticket[];
  onOpenTicket?: (id: string) => void;
  /** Above the lists (after the update notice). */
  top?: ReactNode;
  /** Under the lists (after New look). */
  actions?: ReactNode;
}) {
  const [mine, setMine] = useState<LooksList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<Form>(null);
  const [copying, setCopying] = useState(false);
  const reload = () => listLooks().then(setMine, (e: Error) => setError(e.message));

  // Look tickets on this board that are still being worked on (the board holds every open ticket), by look id. One in
  // Review or Done has finished: its look is in the folder (or its ticket says why not).
  const lookTickets = useMemo(() => {
    const m = new Map<string, { id: string; kind: LookTicketKind; title: string }>();
    for (const t of tickets ?? []) {
      if (t.status === "done" || t.status === "review") continue;
      const l = lookOfTicket(t);
      if (l && !m.has(l.id)) m.set(l.id, { id: t.id, kind: l.kind, title: t.title });
    }
    return m;
  }, [tickets]);
  // The list is read again when a look ticket finishes (its look is in the folder now).
  const workingIds = [...lookTickets.values()].map((t) => t.id).sort().join(",");
  useEffect(() => { void reload(); }, [workingIds]);

  const built: Row[] = [
    { key: BOARD, name: BOARD_LOOK.name, description: BOARD_LOOK.description, thumb: "board", problem: null },
    ...BUILTIN_LOOKS.map((l): Row => ({
      key: builtinKey(l.id), name: l.name, description: l.description, thumb: "look", id: l.id, source: l.kit > KIT_VERSION ? undefined : "builtin",
      problem: l.kit > KIT_VERSION ? "Needs a newer board" : null,
    })),
  ];
  const listed = mine?.looks ?? [];
  const yours: Row[] = listed.map((l) => ({
    key: l.id ? userKey(l.id) : null, name: l.name, description: l.description, thumb: "look", id: l.id ?? undefined, source: "user",
    problem: !l.ok ? l.problem ?? "Can't be used" : (l.kit ?? 1) > KIT_VERSION ? `Needs a newer board (look kit ${l.kit}; this board has kit ${KIT_VERSION})` : null,
    ticket: l.id ? lookTickets.get(l.id) : undefined,
  }));
  const ids = new Set(listed.map((l) => l.id).filter((x): x is string => !!x));
  const making: Row[] = mine ? [...lookTickets.entries()].filter(([id, t]) => !ids.has(id) && t.kind === "make").map(([id, t]) => ({
    key: null, name: t.title.replace(/^Make a look:\s*/, ""), description: "", thumb: "look", problem: null, id, making: true, ticket: { id: t.id, kind: t.kind },
  })) : [];
  const boardKit = mine?.boardKit ?? KIT_VERSION;
  const news = mine?.whatsNew ?? [];
  // Looks written for an older kit, with nothing open for them yet: at most two notices.
  const behind = mine ? listed.filter((l) => l.ok && l.id && (l.kit ?? 1) < boardKit && !lookTickets.has(l.id) && newsFor(l.kit, news).length).slice(0, 2) : [];

  const use = (r: Row) => {
    if (!r.key) return;
    pickLook(r.key, r.name);
    onClose();
  };
  const copyGuide = () => {
    if (!mine) return;
    void copy(mine.guide).then((ok) => { if (ok) toast("Copied the guide's path", { tone: "ok" }); });
  };
  const base = (id: string) => ({ id, guide: mine?.guide ?? "~/.claude-kanban/looks/GUIDE.md", folder: mine?.folder ?? "~/.claude-kanban/looks", kit: boardKit });
  const takenIds = () => [...ids, ...lookTickets.keys()];
  const started = (t: Ticket) => {
    setForm(null);
    toast(`Started "${t.title}". It shows here when it's ready.`, { tone: "ok", action: onOpenTicket ? { label: "Open", run: () => onOpenTicket(t.id) } : undefined });
  };
  const addNews = async (l: { id: string | null; name: string; kit: number | null }) => {
    if (!board || !l.id) return;
    try {
      const t = await startLookTicket(board, { ...base(l.id), kind: "update", name: l.name, lookKit: l.kit ?? 1, news: newsFor(l.kit, news) });
      started(t);
    } catch (e) {
      toast(`Couldn't start it: ${(e as Error).message}`, { tone: "error" });
    }
  };
  const copyBuiltin = async (r: Row) => {
    const b = BUILTIN_LOOKS.find((l) => l.id === r.id);
    if (!b || copying) return;
    setCopying(true);
    try {
      const html = await b.load();
      const name = `${b.name} copy`.slice(0, 40);
      const added = await addLook({ id: lookIdFrom(name, takenIds()), name, description: b.description, kit: b.kit, html });
      await reload();
      toast(`Made "${added.name}" under Yours`, { tone: "ok" });
      if (board) setForm({ kind: "change", id: added.id, name: added.name });
    } catch (e) {
      toast(`Couldn't copy ${b.name}: ${(e as Error).message}`, { tone: "error" });
    } finally {
      setCopying(false);
    }
  };
  const row = (r: Row, i: number) => (
    <LookRow key={r.key ?? `${r.making ? "making" : "odd"}-${r.id ?? i}`} row={r} inUse={!!r.key && r.key === current} onUse={use}
      onChange={(x) => board && x.id && setForm({ kind: "change", id: x.id, name: x.name })} onCopy={(x) => void copyBuiltin(x)}
      onOpenTicket={(id) => { onClose(); onOpenTicket?.(id); }} />
  );

  return (
    <>
    <Modal title="Looks" onClose={onClose} className="looks-dialog">
      <div className="looks-body">
      {board && behind.map((l) => <UpdateNotice key={l.id} name={l.name} news={newsFor(l.kit, news)} onAdd={() => void addNews(l)} />)}
      {top}
      <p className="looks-sec" id="looks-built">Built in</p>
      <ul className="looks-list" aria-labelledby="looks-built">
        {built.map((r) => row(board ? r : { ...r, source: undefined }, 0))}
      </ul>
      <p className="looks-sec" id="looks-yours">Yours</p>
      {error ? <div className="banner error inline" role="alert">Couldn't list your looks: {error}</div>
        : !mine ? (
          <ul className="looks-list" aria-busy="true" aria-label="Loading your looks">
            <li className="look-row skeleton" aria-hidden><span className="look-thumb" /><span className="look-row-text"><b /><small /></span></li>
          </ul>
        ) : (
          <>
            {yours.length + making.length > 0 && (
              <ul className="looks-list" aria-labelledby="looks-yours">
                {yours.map((r, i) => row(board ? r : { ...r, source: undefined }, i))}
                {making.map(row)}
              </ul>
            )}
            {mine.more > 0 && <p className="muted small">And {mine.more} more folders not listed.</p>}
            {board && (
              <div className="looks-new">
                <button type="button" className="btn" onClick={() => setForm({ kind: "make", id: "" })}><PlusIcon size={14} /> New look</button>
              </div>
            )}
            <p className="looks-hint muted small">
              {yours.length + making.length ? "Your looks are folders in " : "No looks of yours yet. A look is a folder in "}
              <code>{mine.folder}</code>. The guide there shows how to make one{board ? ", or press New look and Claude makes it" : ", or ask Claude to read it and make one"}.
              {" "}<button className="link-btn small" onClick={copyGuide}><CopyIcon size={12} /> Copy the guide's path</button>
            </p>
          </>
        )}
      {actions}
      <p className="looks-foot muted small">
        A look only draws the board. Tickets, chats, the Inbox and settings stay the board's own windows, so every new
        feature reaches every look. A look can read the board and open things; it can't change anything on the board.
        In Chrome it can still send what it shows to the internet, so only use looks you or your Claude made, or that
        you have read.
      </p>
      </div>
    </Modal>
    {form && board && (
      <NewLookDialog board={board} look={form.kind === "change" ? { name: form.name } : undefined}
        base={base(form.kind === "change" ? form.id : form.id || "my-look")}
        onClose={() => setForm(null)}
        onStarted={(t) => started(t)}
        idFor={form.kind === "make" ? (words) => lookIdFrom(words, takenIds()) : undefined} />
    )}
    </>
  );
}
