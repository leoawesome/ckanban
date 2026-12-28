import { useEffect, useRef, useState } from "react";
import { FormError } from "../../components/formParts";
import { Modal, ModalCancel } from "../../components/Modal";
import { toast } from "../../components/toast";
import { api, type Profile } from "../../lib/api";
import { orderBoards } from "../../lib/boardOrder";
import { OptionRow, RadioGroup } from "../desk/rows";
import { homePath, post, useAction, type HomeBoard } from "./botHome";

/** Saves a teammate's home board (null: none) and answers how it is now. `slug`: the board its page is open on. */
const saveHome = (slug: string, id: string, board: string | null) =>
  post<{ homeBoard: HomeBoard | null }>(`${homePath(slug, id)}/home`, { homeBoard: board }).then((r) => r.homeBoard);

/** "Home board" on a teammate's page: the board its chat on the Chat page happens on, or none. */
export function HomeBoardSheet({ slug, id, label, now, onSaved, onClose }: {
  slug: string;
  id: string;
  /** The teammate's name. */
  label: string;
  now: HomeBoard | null;
  /** After Save, and again after Undo. */
  onSaved: () => void;
  onClose: () => void;
}) {
  const [boards, setBoards] = useState<Profile[] | null>(null);
  const [pick, setPick] = useState(now?.slug ?? null);
  const { run, busy, error } = useAction();
  const load = () => void run(async () => setBoards(orderBoards(await api.profiles())));
  useEffect(load, []);
  // In a long list the board it has now may be further down.
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { if (boards) list.current?.querySelector("[aria-checked=true]")?.scrollIntoView?.({ block: "nearest" }); }, [boards]);
  const picked = boards?.find((b) => b.slug === pick);
  const undo = () => saveHome(slug, id, now?.slug ?? null).then(onSaved, (e) => toast((e as Error).message, { tone: "error" }));
  const save = () => void run(async () => {
    const home = await saveHome(slug, id, pick);
    toast(home ? `${label}’s home is ${home.name}` : `${label} has no home board`, { action: { label: "Undo", run: () => void undo() } });
    onSaved();
    onClose();
  });
  return (
    <Modal title={`${label}’s home board`} onClose={onClose} className="tp-sheet tp-home">
      {boards ? (
        <div ref={list} className="tp-opts"><RadioGroup label="Board">
          <OptionRow title="No home board" sub="Visits a board for each request, as now" picked={pick === null} onPick={() => setPick(null)} />
          {boards.map((b) => <OptionRow key={b.slug} title={b.name} picked={pick === b.slug} onPick={() => setPick(b.slug)} />)}
        </RadioGroup></div>
      ) : !error && <p className="tp-sub" role="status">Opening the boards…</p>}
      {picked && <p className="tp-hint">Your chat with {label} happens in {picked.name}. It can still visit and work on every other board, and your messages stay.</p>}
      <FormError>{error}</FormError>
      <div className="tp-foot">
        {boards || !error
          ? <button type="button" className="btn primary" disabled={busy || !boards || pick === (now?.slug ?? null)} onClick={save}>Save</button>
          : <button type="button" className="btn primary" disabled={busy} onClick={load}>Try again</button>}
        <ModalCancel />
      </div>
    </Modal>
  );
}
