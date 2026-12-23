// "Who starts at the desk" in the New ticket form: the teammates' faces on the desk's edge, one to pick, and a sentence
// under them that says what will happen. Many teammates: the first ones and "All", a list with a search. One teammate:
// "Add" brings in another. Nobody yet: an empty seat that opens setup.
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { usePhone } from "../../hooks/usePhone";
import type { ProviderId } from "../../lib/models";
import type { Teammate, Teammates } from "../../lib/api/types/huddle";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { EmptySeat } from "../desk/DeskFace";
import { FaceRow, TeammateRow } from "../desk/rows";
import { clockTime } from "../usage/limitText";
import { type Asks, everyoneRests, faceRow, findMates, restsText, ROW_DESKTOP, ROW_PHONE, startsFirst, startSentence } from "./startWords";

const clock = (iso: string) => clockTime(iso);

export function WhoStarts({ mates, boardAi, only, picked, asks, words, onPick, onAdd, onSetup }: {
  mates: Teammates;
  boardAi?: ProviderId | null;
  /** Left out of the row: they can't take this ticket (a linked Claude Code chat goes on with a teammate on Claude). */
  only?: (m: Teammate) => boolean;
  picked: Teammate | null;
  asks: Asks;
  /** The description beside a link or picture says what to do. */
  words?: boolean;
  onPick: (m: Teammate) => void;
  onAdd: () => void;
  onSetup: () => void;
}) {
  const phone = usePhone();
  const saved = useSavedAvatars();
  const [all, setAll] = useState(false);
  const list = only ? mates.teammates.filter(only) : mates.teammates;
  if (!list.length) {
    return (
      <div className="who-starts">
        <span className="field-label">Who starts at the desk</span>
        <button type="button" className="who-empty" onClick={mates.needsFirst ? onSetup : onAdd}>
          <EmptySeat size={40} />
          <span><b>Nobody here yet</b><small>{mates.needsFirst ? "Meet your first teammate." : "Add a teammate to start a ticket."}</small></span>
        </button>
      </div>
    );
  }
  const face = (m: Teammate) => ({ ...deskMate(m.name, { ai: m.runsOn.ai, name: m.label, saved }), handle: m.handle ?? m.name, state: m.canWork ? "plain" as const : "resting" as const });
  const row = faceRow(list, startsFirst(list, boardAi), phone ? ROW_PHONE : ROW_DESKTOP);
  // Keep a teammate picked through search visible, even when their usual slot is off the row.
  const visible = !picked || row.shown.includes(picked) ? row.shown : [...row.shown.slice(0, -1), picked];
  const says = picked && startSentence(list, picked, clock, asks, words);
  return (
    <div className="who-starts">
      <FaceRow compact label="Who starts at the desk" mates={visible.map(face)} picked={picked?.handle ?? picked?.name ?? ""} onPick={(h) => { const m = list.find((x) => (x.handle ?? x.name) === h); if (m) onPick(m); }}
        more={row.all ? { label: "All", onClick: () => setAll(true) } : !only ? { label: "Add", onClick: onAdd } : undefined} />
      {picked && says ? <p className={picked.canWork ? "sr-only" : "who-says"} role="status">{everyoneRests(list) && "Everyone is resting. "}<b>{says.who}</b>{says.rest}</p> : <p className="who-says" role="status">{mates.defaultProblem ?? "Choose a teammate for this ticket."}</p>}
      {all && <EveryoneSheet onAdd={only ? undefined : onAdd} list={list} picked={picked} face={face} onPick={(m) => { onPick(m); setAll(false); }} onClose={() => setAll(false)} />}
    </div>
  );
}

function EveryoneSheet({ onAdd, list, picked, face, onPick, onClose }: {
  onAdd?: () => void;
  list: Teammate[];
  picked: Teammate | null;
  face: (m: Teammate) => ReturnType<typeof deskMate>;
  onPick: (m: Teammate) => void;
  onClose: () => void;
}) {
  const phone = usePhone(); // the keyboard would hide the list
  const [q, setQ] = useState("");
  const found = findMates(list, q);
  return (
    <Modal title="Who starts at the desk" onClose={onClose} className="who-all" focusDialog={phone}>
      <div className="who-all-in">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a teammate" aria-label="Find a teammate" autoComplete="off" />
        <div className="who-list">
          {found.map((m) => (
            <TeammateRow key={m.name} mate={face(m)} state={m.canWork ? "plain" : "resting"} does={m.does} where={restsText(m, clock)} quiet isDefault={m.isDefault} selected={m.name === picked?.name} onClick={() => onPick(m)} />
          ))}
          {!found.length && <p className="muted" role="status">No teammate matches “{q.trim()}”.</p>}
        </div>
        {onAdd && <button type="button" className="btn" onClick={() => { onClose(); onAdd(); }}>Add teammate</button>}
      </div>
    </Modal>
  );
}
