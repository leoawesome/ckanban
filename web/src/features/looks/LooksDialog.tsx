// The Looks list (mockup i-looks.html): Built in (Board, then the looks that ship with the app) and Yours (folders in
// the looks folder), each with Use or In use. A Modal: centred on a computer, a bottom sheet on a phone.
import { useEffect, useState, type ReactNode } from "react";
import { Modal } from "../../components/Modal";
import { CopyIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { copy } from "../../lib/api";
import { BOARD_LOOK, BUILTIN_LOOKS } from "./builtin";
import { KIT_VERSION } from "./kit";
import { BOARD, builtinKey, pickLook, userKey, type LookKey } from "./lookChoice";
import { listLooks, type LooksList } from "./looksApi";

interface Row { key: LookKey | null; name: string; description: string; thumb: "board" | "look"; problem: string | null }

/** A small picture of the look: the plain board as columns, any other look as a framed tile with its first letter. */
function Thumb({ kind, name }: { kind: Row["thumb"]; name: string }) {
  return kind === "board"
    ? <span className="look-thumb board" aria-hidden><i /><i /><i /><i /></span>
    : <span className="look-thumb" aria-hidden>{(name.trim()[0] ?? "?").toUpperCase()}</span>;
}

function LookRow({ row, inUse, onUse }: { row: Row; inUse: boolean; onUse: (r: Row) => void }) {
  return (
    <li className="look-row">
      <Thumb kind={row.thumb} name={row.name} />
      <span className="look-row-text">
        <b>{row.name}</b>
        {row.problem ? <small className="look-row-problem">{row.problem}</small> : row.description && <small>{row.description}</small>}
      </span>
      {inUse ? <span className="chip on look-in-use">In use</span>
        : row.key && !row.problem ? <button className="btn small" onClick={() => onUse(row)} aria-label={`Use ${row.name}`}>Use</button>
        : null}
    </li>
  );
}

export function LooksDialog({ current, onClose, top, actions }: {
  /** The look in use on this device. */
  current: LookKey;
  onClose: () => void;
  /** Above the lists: the place for the "New in this update" notice (a later task fills it). */
  top?: ReactNode;
  /** Under the lists: the place for the New look button (a later task fills it). */
  actions?: ReactNode;
}) {
  const [mine, setMine] = useState<LooksList | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    listLooks().then(setMine, (e: Error) => setError(e.message));
  }, []);

  const built: Row[] = [
    { key: BOARD, name: BOARD_LOOK.name, description: BOARD_LOOK.description, thumb: "board", problem: null },
    ...BUILTIN_LOOKS.map((l): Row => ({
      key: builtinKey(l.id), name: l.name, description: l.description, thumb: "look",
      problem: l.kit > KIT_VERSION ? "Needs a newer board" : null,
    })),
  ];
  const yours: Row[] = (mine?.looks ?? []).map((l) => ({
    key: l.id ? userKey(l.id) : null, name: l.name, description: l.description, thumb: "look",
    problem: !l.ok ? l.problem ?? "Can't be used" : (l.kit ?? 1) > KIT_VERSION ? `Needs a newer board (look kit ${l.kit}; this board has kit ${KIT_VERSION})` : null,
  }));
  const use = (r: Row) => {
    if (!r.key) return;
    pickLook(r.key, r.name);
    onClose();
  };
  const copyGuide = () => {
    if (!mine) return;
    void copy(mine.guide).then((ok) => { if (ok) toast("Copied the guide's path", { tone: "ok" }); });
  };

  return (
    <Modal title="Looks" onClose={onClose} className="looks-dialog">
      <div className="looks-body">
      {top}
      <p className="looks-sec" id="looks-built">Built in</p>
      <ul className="looks-list" aria-labelledby="looks-built">
        {built.map((r) => <LookRow key={r.key!} row={r} inUse={r.key === current} onUse={use} />)}
      </ul>
      <p className="looks-sec" id="looks-yours">Yours</p>
      {error ? <div className="banner error inline" role="alert">Couldn't list your looks: {error}</div>
        : !mine ? (
          <ul className="looks-list" aria-busy="true" aria-label="Loading your looks">
            <li className="look-row skeleton" aria-hidden><span className="look-thumb" /><span className="look-row-text"><b /><small /></span></li>
          </ul>
        ) : (
          <>
            {yours.length > 0 && (
              <ul className="looks-list" aria-labelledby="looks-yours">
                {yours.map((r, i) => <LookRow key={r.key ?? `odd-${i}`} row={r} inUse={r.key === current} onUse={use} />)}
              </ul>
            )}
            {mine.more > 0 && <p className="muted small">And {mine.more} more folders not listed.</p>}
            <p className="looks-hint muted small">
              {yours.length ? "Your looks are folders in " : "No looks of yours yet. A look is a folder in "}
              <code>{mine.folder}</code>. The guide there shows how to make one, or ask Claude to read it and make one.
              {" "}<button className="link-btn small" onClick={copyGuide}><CopyIcon size={12} /> Copy the guide's path</button>
            </p>
          </>
        )}
      {actions}
      <p className="looks-foot muted small">
        A look only draws the board. Tickets, chats, the Inbox and settings stay the board's own windows, so every new
        feature reaches every look. A look can read the board and open things; it can't start, move or delete anything,
        or reach the internet.
      </p>
      </div>
    </Modal>
  );
}
