import { useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type BoardCount, type BoardItem, type Profile, type Ticket } from "../../lib/api";
import { avatarColor, avatarLetter } from "../avatar/avatar";
import { Modal, ModalCancel } from "../../components/Modal";
import { Select } from "../../components/Select";

/** The board dropdown's "All boards" (no board slug can be this). */
export const ALL_BOARDS = "*";

/** Two boards can hold items with the same id, so a picked item is named by its board and its id. */
export const itemKey = (i: BoardItem) => `${i.board}/${i.id}`;
export function itemOf(key: string | null): BoardItem | undefined {
  const cut = key?.indexOf("/") ?? -1;
  return key && cut > 0 ? { board: key.slice(0, cut), id: key.slice(cut + 1) } : undefined;
}

/** A board's own list in the shape of the all-boards one: every row and the detail say their board. */
export function ownBoard<R extends object, D extends object, P extends object>(page: P & { rows: R[]; detail?: D | null }, board: string) {
  const { rows, detail, ...rest } = page;
  return { ...rest, rows: rows.map(r => ({ ...r, board })), detail: detail ? { ...detail, board } : null };
}

/** Rows as the server sent them (board after board), split at each new board. */
export function byBoard<T extends { board: string }>(rows: T[]): { board: string; rows: T[] }[] {
  const out: { board: string; rows: T[] }[] = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (last?.board === row.board) last.rows.push(row);
    else out.push({ board: row.board, rows: [row] });
  }
  return out;
}

export type BoardName = Pick<Profile, "slug" | "name">;
export const boardOf = (boards: BoardName[], slug: string): BoardName => boards.find(b => b.slug === slug) ?? { slug, name: slug };

/** A board's letter square and name. */
export function BoardMark({ board }: { board: BoardName }) {
  return <span className="routine-board">
    <span className="profile-avatar" style={{ background: avatarColor(board.slug) }} aria-hidden>{avatarLetter(board.name)}</span>
    <span>{board.name}</span>
  </span>;
}

/** Which board's items the page shows. counts: each board's number of items for the open tab (null: not loaded). */
export function BoardSelect({ value, boards, counts, onChange }: {
  value: string; boards: BoardName[]; counts: { boards: BoardCount[]; total: number } | null; onChange: (value: string) => void;
}) {
  const count = (slug: string) => {
    if (!counts) return "";
    if (slug === ALL_BOARDS) return String(counts.total);
    const b = counts.boards.find(x => x.slug === slug);
    return b?.error ? "can't read" : String(b?.total || "none");
  };
  return <Select className="routine-boards" ariaLabel="Boards shown" value={value} onChange={onChange}
    menuClassName="routine-menu" menuMaxHeight={440}
    options={[{ value: ALL_BOARDS, label: "All boards" },
      ...boards.map((b, i) => ({ value: b.slug, label: b.name, dividerBefore: !i }))]}
    renderOption={o => <>
      {o.value === ALL_BOARDS ? <span>All boards</span> : <BoardMark board={boardOf(boards, o.value)} />}
      <span className="routine-count">{count(o.value)}</span>
    </>}
    renderValue={() => value === ALL_BOARDS ? "All boards" : <BoardMark board={boardOf(boards, value)} />} />;
}

/** With "All boards" chosen, a new item first asks which board it is for. */
export function AskBoard({ title, boards, initial, onPick, onClose }: {
  title: string; boards: BoardName[]; initial: string; onPick: (slug: string) => void; onClose: () => void;
}) {
  const [slug, setSlug] = useState(initial);
  return <Modal title={title} onClose={onClose}>
    <form className="form" onSubmit={e => { e.preventDefault(); onPick(slug); }}>
      <div className="field">
        <span className="field-label">Which board?</span>
        <Select ariaLabel="Board" value={slug} onChange={setSlug} menuClassName="routine-menu"
          options={boards.map(b => ({ value: b.slug, label: b.name }))}
          renderOption={o => <BoardMark board={boardOf(boards, o.value)} />}
          renderValue={() => <BoardMark board={boardOf(boards, slug)} />} />
      </div>
      <div className="form-actions"><ModalCancel /><button type="submit" className="btn primary">Continue</button></div>
    </form>
  </Modal>;
}

/** Asks which board first when all are shown, else goes on with the one shown. */
export function useAskBoard(scope: string, home: string, boards: BoardName[]) {
  const [ask, setAsk] = useState<{ title: string; go: (slug: string) => void } | null>(null);
  return {
    pickBoard: (title: string, go: (slug: string) => void) => scope === ALL_BOARDS ? setAsk({ title, go }) : go(scope),
    askBoard: ask && <AskBoard title={ask.title} boards={boards} initial={home} onClose={() => setAsk(null)}
      onPick={slug => { setAsk(null); ask.go(slug); }} />,
  };
}

/** The boards an all-boards list couldn't read. */
export function BoardErrors({ boards, retry }: { boards?: BoardCount[]; retry: () => void }) {
  const failed = boards?.filter(b => b.error) ?? [];
  if (!failed.length) return null;
  return <div className="load-banner err">
    <span role="status">Couldn't read {failed.map(b => b.name).join(", ")}. The other boards are shown.</span>
    <button type="button" className="btn small" onClick={retry}>Retry</button>
  </div>;
}

type Live = Parameters<Parameters<typeof subscribe>[0]>[0];

/** Moves a moment after the first change `wants` takes, and on a reconnect. */
function useChanges(wants: (e: Live) => boolean) {
  const [tick, setTick] = useState(0);
  const want = useRef(wants);
  want.current = wants;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { timer ??= setTimeout(() => { timer = undefined; setTick(n => n + 1); }, 300); };
    const off = subscribe(e => { if (want.current(e)) soon(); });
    const offReconnect = onReconnect(soon);
    return () => { clearTimeout(timer); off(); offReconnect(); };
  }, []);
  return tick;
}

const itemChange = (e: Live) => e.type === "schedule.updated" || e.type === "loop.updated" || e.type === "job.updated"
  || (e.type === "ticket.updated" && !!(e.ticket.scheduleId || e.ticket.source?.loopId));

/** Changes on the shown boards other than the top bar's (its own arrive with the board's data). */
export const useOtherBoards = (home: string, scope: string) =>
  useChanges(e => itemChange(e) && "profile" in e && e.profile !== home && (scope === ALL_BOARDS || e.profile === scope));

/** Each board's number of items, kept current for the dropdown; null until read (the page works without it). */
export function useBoardCounts(kind: "schedules" | "loops") {
  const tick = useChanges(e => e.type === "profile.updated" || e.type === (kind === "loops" ? "loop.updated" : "schedule.updated"));
  const [got, setGot] = useState<{ kind: string; boards: BoardCount[]; total: number } | null>(null);
  useEffect(() => {
    let live = true;
    api.routineCounts(kind).then(c => { if (live && Array.isArray(c?.boards)) setGot({ ...c, kind }); }, () => {});
    return () => { live = false; };
  }, [kind, tick]);
  return got?.kind === kind ? got : null;
}

/** A board's tickets for a form's pickers: the page's own list for the top bar's board, else read once when needed. */
export function useBoardTickets(board: string | null, home: string, tickets: Ticket[]): Ticket[] {
  const [got, setGot] = useState<{ board: string; tickets: Ticket[] } | null>(null);
  useEffect(() => {
    if (!board || board === home) return;
    let live = true;
    // The board's unfinished work, as the top bar's board loads it: never every Done ticket.
    api.boardTickets(board).then(p => { if (live) setGot({ board, tickets: p.tickets }); }, () => {});
    return () => { live = false; };
  }, [board, home]);
  return !board || board === home ? tickets : got?.board === board ? got.tickets : [];
}

