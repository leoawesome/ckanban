// The Looks list (mockup i-looks.html): Built in (Board, then the looks that ship with the app) and Yours (folders in
// the looks folder), each with Use or In use. A Modal: centred on a computer, a bottom sheet on a phone.
// Making looks (NewLookDialog.tsx, lookTicket.ts): New look, "Ask Claude to change it" on your own looks, "Make a copy
// to change" on built-in ones, rows for looks Claude is making (linked to their ticket), and the "New in this update"
// notice when the board's kit is newer than one of your looks.
// Delete on your own looks (never built-in ones): asks first, moves the folder to the looks folder's `.old/`, and its
// toast's Undo puts it back. Deleting the look in use here shows Board again and forgets the look's allowed mark.
import { useEffect, useLayoutEffect, useRef, useMemo, useState, type ReactNode } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal } from "../../components/Modal";
import { CopyIcon, PlusIcon, TrashIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { api, copy, type Ticket } from "../../lib/api";
import { BOARD_LOOK, BUILTIN_LOOKS } from "./builtin";
import { KIT_VERSION } from "./kit";
import { BOARD, builtinKey, forgetLook, pickLook, userKey, type LookKey } from "./lookChoice";
import { disallowLook } from "./lookTrust";
import { addLook, deleteLook, listLooks, restoreLook, type LooksList } from "./looksApi";
import { lookIdFrom, lookOfTicket, newsFor, newsLine, type LookTicketKind } from "./lookTicket";
import { NewLookDialog, startLookTicket } from "./NewLookDialog";
import { dropLookTickets, finished, keptLookTickets, type KeptLookTicket } from "./lookTicketsKept";

interface Row {
  key: LookKey | null; name: string; description: string; thumb: "board" | "look"; problem: string | null;
  /** A user look's id (its folder), or a built-in look's id for "Make a copy to change". */
  id?: string; source?: "builtin" | "user";
  /** A look ticket still open for this look; `board` and `boardName` when it runs on another board. */
  ticket?: { id: string; kind: LookTicketKind; board?: string; boardName?: string };
  /** Claude is making it: no folder yet. */
  making?: boolean;
  /** A folder of the user's with a look's id: it can be deleted (not while Claude works on it). */
  deletable?: boolean;
}

/** A small picture of the look: the plain board as columns, any other look as a framed tile with its first letter. */
function Thumb({ kind, name, making }: { kind: Row["thumb"]; name: string; making?: boolean }) {
  return kind === "board"
    ? <span className="look-thumb board" aria-hidden><i /><i /><i /><i /></span>
    : <span className={`look-thumb${making ? " making" : ""}`} aria-hidden>{(name.trim()[0] ?? "?").toUpperCase()}</span>;
}

function LookRow({ row, inUse, onUse, onChange, onCopy, onDelete, onOpenTicket }: {
  row: Row; inUse: boolean; onUse: (r: Row) => void; onChange: (r: Row) => void; onCopy: (r: Row) => void; onDelete: (r: Row) => void;
  onOpenTicket: (t: NonNullable<Row["ticket"]>) => void;
}) {
  const canChange = row.source === "user" && !!row.id && !row.problem;
  const busyWords = (row.making ? "Your teammate is making it" : row.ticket?.kind === "update" ? "Your teammate is adding what's new" : "Your teammate is changing it")
    + (row.ticket?.boardName ? ` on the board ${row.ticket.boardName}` : "");
  return (
    <li className={`look-row${row.making ? " making" : ""}`}>
      <Thumb kind={row.thumb} name={row.name} making={row.making} />
      <span className="look-row-text">
        <b>{row.name}</b>
        {row.problem ? <small className="look-row-problem">{row.problem}</small> : row.description && !row.making && <small>{row.description}</small>}
        {row.ticket ? (
          <small className="look-row-busy">
            {busyWords}. <button type="button" className="link-btn small" onClick={() => onOpenTicket(row.ticket!)}>Open its ticket</button>
          </small>
        ) : canChange || row.deletable ? (
          <span className="look-row-acts">
            {canChange && <button type="button" className="link-btn small look-row-act" onClick={() => onChange(row)}>Ask your teammate to change it</button>}
            {row.deletable && (
              <button type="button" className="link-btn small look-row-act danger" onClick={() => onDelete(row)} aria-label={`Delete ${row.name}`}>
                <TrashIcon size={12} /> Delete
              </button>
            )}
          </span>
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

export function LooksDialog({ current, onClose, board, boardName, tickets, onOpenTicket, onOpenTicketOn, top, actions }: {
  /** The look in use on this device. */
  current: LookKey;
  onClose: () => void;
  /** The board in view (look tickets start there) and the tickets the page holds (open look tickets show as rows). */
  board?: string;
  tickets?: Ticket[];
  onOpenTicket?: (id: string) => void;
  /** The board's name (kept with look tickets started here), and opening a ticket on another board (the Inbox's way). */
  boardName?: string;
  onOpenTicketOn?: (board: string, id: string) => void;
  /** Above the lists (after the update notice). */
  top?: ReactNode;
  /** Under the lists (after New look). */
  actions?: ReactNode;
}) {
  const [mine, setMine] = useState<LooksList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<Form>(null);
  const [copying, setCopying] = useState(false);
  const [deleting, setDeleting] = useState<Row | null>(null);
  const [loading, setLoading] = useState(false);
  const activeRead = useRef<Promise<LooksList> | null>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const newLook = useRef<HTMLButtonElement>(null);
  const yoursHeading = useRef<HTMLParagraphElement>(null);
  const restoreFocus = useRef(false);

  const reload = async () => {
    const read = listLooks();
    activeRead.current = read;
    setLoading(true);
    try {
      const list = await read;
      if (activeRead.current !== read) return;
      restoreFocus.current = document.activeElement === retry.current;
      setMine(list);
      setError(null);
    } catch (e) {
      if (activeRead.current === read) setError(e instanceof Error && e.message || "No response from the board.");
    } finally {
      if (activeRead.current === read) {
        activeRead.current = null;
        setLoading(false);
      }
    }
  };
  useLayoutEffect(() => {
    if (restoreFocus.current) (newLook.current ?? yoursHeading.current)?.focus();
    restoreFocus.current = false;
  }, [mine]);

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
  // Look tickets this browser started on other boards (lookTicketsKept.ts): each is checked with one small request,
  // only while this list is open (never by loading another board's tickets). One in Review or Done, or gone, is
  // dropped; so is one whose new look is in the folder (below, once the list of looks is in).
  const [elsewhere, setElsewhere] = useState<KeptLookTicket[]>([]);
  useEffect(() => {
    let live = true;
    const kept = keptLookTickets();
    // This board's: the page holds its open tickets. A finished one is dropped; one not in the page is left alone
    // (the list is capped, so it ages out).
    const here = kept.filter((e) => e.board === board);
    dropLookTickets(here.filter((e) => finished(e, tickets?.find((t) => t.id === e.id), null)));
    const others = kept.filter((e) => e.board !== board);
    void Promise.all(others.map((e) => api.ticket(e.board, e.id).then(
      (t) => ({ e, t: { status: t.status } as { status: string } | null | undefined }),
      // The board answers "ticket … not found" or "board … not found" for one that is gone; any other error (the
      // board isn't answering) keeps it, unshown.
      (err: Error) => ({ e, t: /not found/i.test(err.message) ? null : undefined }),
    ))).then((rs) => {
      if (!live) return;
      dropLookTickets(rs.filter((r) => finished(r.e, r.t, null)).map((r) => r.e));
      setElsewhere(rs.filter((r) => r.t && !finished(r.e, r.t, null)).map((r) => r.e));
    });
    return () => { live = false; };
    // Once per opening of the list (and per board): the checks don't repeat on every board update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [board]);
  // The list is read again when a look ticket finishes (its look is in the folder now).
  const workingIds = [...lookTickets.values()].map((t) => t.id).sort().join(",");
  useLayoutEffect(() => {
    void reload();
    return () => { activeRead.current = null; };
  }, [board, workingIds]);

  const built: Row[] = [
    { key: BOARD, name: BOARD_LOOK.name, description: BOARD_LOOK.description, thumb: "board", problem: null },
    ...BUILTIN_LOOKS.map((l): Row => ({
      key: builtinKey(l.id), name: l.name, description: l.description, thumb: "look", id: l.id, source: l.kit > KIT_VERSION ? undefined : "builtin",
      problem: l.kit > KIT_VERSION ? "Needs a newer board" : null,
    })),
  ];
  const listed = mine?.looks ?? [];
  const ids = new Set(listed.map((l) => l.id).filter((x): x is string => !!x));
  // Kept look tickets on other boards, by look id (a ticket on this board wins), minus new looks already in the folder.
  const away = useMemo(() => {
    const m = new Map<string, KeptLookTicket>();
    for (const e of elsewhere) if (!lookTickets.has(e.look) && !m.has(e.look) && !(mine && finished(e, undefined, ids))) m.set(e.look, e);
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elsewhere, lookTickets, mine]);
  useEffect(() => {
    if (!mine) return;
    const done = elsewhere.filter((e) => finished(e, undefined, ids));
    if (done.length) { dropLookTickets(done); setElsewhere((l) => l.filter((e) => !done.includes(e))); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mine, elsewhere]);
  const awayTicket = (e: KeptLookTicket) => ({ id: e.id, kind: e.kind, board: e.board, boardName: e.boardName });
  const yours: Row[] = listed.map((l): Row => ({
    key: l.id ? userKey(l.id) : null, name: l.name, description: l.description, thumb: "look", id: l.id ?? undefined, source: "user",
    problem: !l.ok ? l.problem ?? "Can't be used" : (l.kit ?? 1) > KIT_VERSION ? `Needs a newer board (look kit ${l.kit}; this board has kit ${KIT_VERSION})` : null,
    ticket: l.id ? lookTickets.get(l.id) ?? (away.has(l.id) ? awayTicket(away.get(l.id)!) : undefined) : undefined,
  })).map((r) => ({ ...r, deletable: !!r.id && !r.ticket }));
  const making: Row[] = mine ? [...lookTickets.entries()].filter(([id, t]) => !ids.has(id) && t.kind === "make").map(([id, t]) => ({
    key: null, name: t.title.replace(/^Make a look:\s*/, ""), description: "", thumb: "look", problem: null, id, making: true, ticket: { id: t.id, kind: t.kind },
  })) : [];
  // New looks Claude is making on other boards.
  if (mine) for (const [id, e] of away) if (!ids.has(id) && e.kind === "make") {
    making.push({ key: null, name: e.title.replace(/^Make a look:\s*/, ""), description: "", thumb: "look", problem: null, id, making: true, ticket: awayTicket(e) });
  }
  const boardKit = mine?.boardKit ?? KIT_VERSION;
  const news = mine?.whatsNew ?? [];
  // Looks written for an older kit, with nothing open for them yet: at most two notices.
  const behind = mine ? listed.filter((l) => l.ok && l.id && (l.kit ?? 1) < boardKit && !lookTickets.has(l.id) && !away.has(l.id) && newsFor(l.kit, news).length).slice(0, 2) : [];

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
  const takenIds = () => [...ids, ...lookTickets.keys(), ...away.keys()];
  const started = (t: Ticket) => {
    setForm(null);
    toast(`Started "${t.title}". It shows here when it's ready.`, { tone: "ok", action: onOpenTicket ? { label: "Open", run: () => onOpenTicket(t.id) } : undefined });
  };
  const addNews = async (l: { id: string | null; name: string; kit: number | null }) => {
    if (!board || !l.id) return;
    try {
      const t = await startLookTicket(board, { ...base(l.id), kind: "update", name: l.name, lookKit: l.kit ?? 1, news: newsFor(l.kit, news) }, boardName);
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
  // Delete: the folder moves to .old/ on the server. The look in use here goes back to Board and its allowed mark is
  // forgotten (a look of that name made later asks again). Undo puts the newest kept copy back; it isn't chosen again.
  const removeLook = async (r: Row) => {
    if (!r.id) return;
    const id = r.id;
    await deleteLook(id);
    setDeleting(null);
    const k = userKey(id);
    disallowLook(k);
    forgetLook(k);
    await reload();
    toast(`Deleted ${r.name}`, {
      tone: "ok",
      action: {
        label: "Undo",
        run: () => void restoreLook(id).then(
          () => { void reload(); toast(`${r.name} is back under Yours`, { tone: "ok" }); },
          (e: Error) => toast(`Couldn't put ${r.name} back: ${e.message}`, { tone: "error" }),
        ),
      },
    });
  };
  const row = (r: Row, i: number) => (
    <LookRow key={r.key ?? `${r.making ? "making" : "odd"}-${r.id ?? i}`} row={r} inUse={!!r.key && r.key === current} onUse={use}
      onDelete={setDeleting}
      onChange={(x) => board && x.id && setForm({ kind: "change", id: x.id, name: x.name })} onCopy={(x) => void copyBuiltin(x)}
      onOpenTicket={(t) => { onClose(); if (t.board && t.board !== board) onOpenTicketOn?.(t.board, t.id); else onOpenTicket?.(t.id); }} />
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
      <p className="looks-sec" id="looks-yours" ref={yoursHeading} tabIndex={-1}>Yours</p>
      {error && (
        <div className="banner error inline load-error recovery" role="alert">
          <span style={{ overflowWrap: "anywhere" }}>{mine ? "Couldn't refresh your looks" : "Couldn't list your looks"}: {error}</span>
          <button ref={retry} type="button" className="btn" aria-disabled={loading}
            onClick={() => { if (!activeRead.current) void reload(); }}>
            {loading ? "Trying…" : "Try again"}
          </button>
        </div>
      )}
      {!mine ? !error && (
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
                <button ref={newLook} type="button" className="btn" onClick={() => setForm({ kind: "make", id: "" })}><PlusIcon size={14} /> New look</button>
              </div>
            )}
            <p className="looks-hint muted small">
              {yours.length + making.length ? "Your looks are folders in " : "No looks of yours yet. A look is a folder in "}
              <code>{mine.folder}</code>. The guide there shows how to make one{board ? ", or press New look and your teammate makes it" : ", or ask your teammate to read it and make one"}.
              {" "}<button className="link-btn small" onClick={copyGuide}><CopyIcon size={12} /> Copy the guide's path</button>
            </p>
          </>
        )}
      {actions}
      <p className="looks-foot muted small">
        A look only draws the board. Tickets, chats, the Inbox and settings stay the board's own windows, so every new
        feature reaches every look. A look can read the board and open things; it can't change anything on the board.
        In Chrome it can still send what it shows to the internet, so only use looks you or a teammate made, or that
        you have read.
      </p>
      </div>
    </Modal>
    {deleting && (
      <ConfirmDialog title={`Delete ${deleting.name}?`} confirmLabel="Delete" busyLabel="Deleting…"
        onConfirm={() => removeLook(deleting)} onCancel={() => setDeleting(null)}>
        <p>
          It leaves your looks{deleting.key === current ? " and the board shows Board again" : ""}. A copy is kept
          in your looks folder, in <code>.old</code>, so you can undo it right after.
        </p>
      </ConfirmDialog>
    )}
    {form && board && (
      <NewLookDialog board={board} boardName={boardName} look={form.kind === "change" ? { name: form.name } : undefined}
        base={base(form.kind === "change" ? form.id : form.id || "my-look")}
        onClose={() => setForm(null)}
        onStarted={(t) => started(t)}
        idFor={form.kind === "make" ? (words) => lookIdFrom(words, takenIds()) : undefined} />
    )}
    </>
  );
}
