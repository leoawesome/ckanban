// "Remove Codex?": takes an AI out of every place on all boards. It lists who runs on it (each leaves the team or moves to
// the next AI), who takes over what the leaving ones did, and what stops. When something changed meanwhile, the board
// answers with what there is to choose now: it shows in place, with the picks that still stand. Styles: `.tp-*`.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { FormError } from "../../components/formParts";
import { Modal } from "../../components/Modal";
import { Select } from "../../components/Select";
import { api } from "../../lib/api";
import type { AiRemoval, AiRemoved } from "../../lib/api/types/providers";
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { machine } from "../../lib/host";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { SOFTWARE } from "../joining/joinText";
import { handleIn, TakerPick } from "../team/TeamSheets";
import { choices, fateOf, NO_PICKS, removalBody, SHOWN, takeNote, teammateNote, unused, type Fate, type RemovalPicks } from "./aiRemovalText";

/** A list that shows its first rows and the number of the rest. */
function Some<T>({ items, children }: { items: T[]; children: (item: T) => ReactNode }) {
  const [all, setAll] = useState(false);
  // One row behind a button takes the same room as the row.
  const cut = !all && items.length > SHOWN + 1;
  return <>
    {(cut ? items.slice(0, SHOWN) : items).map(children)}
    {cut && <button type="button" className="tp-link" onClick={() => setAll(true)}>Show {items.length - SHOWN} more</button>}
  </>;
}

function Line({ title, note, warn, children }: { title: string; note: string; warn?: boolean; children?: ReactNode }) {
  return (
    <div className="tp-give">
      <span className="tp-ln-n"><span className="tp-ln-t">{title}</span><small className={warn ? "warn" : undefined}>{note}</small></span>
      {children}
    </div>
  );
}

export function RemoveAi({ slug, ai, app, signedIn, onRemoved, onClose }: {
  slug: string;
  ai: ProviderId;
  /** The app it comes with ("ChatGPT"), when it has one. */
  app: string | null;
  signedIn: boolean;
  onRemoved: (r: AiRemoved) => void;
  onClose: () => void;
}) {
  const name = AI_NAMES[ai];
  const saved = useSavedAvatars();
  const [v, setV] = useState<AiRemoval | null>(null);
  const [p, setP] = useState<RemovalPicks>(NO_PICKS);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    api.aiRemoval(slug, ai).then((x) => { if (live.current) setV(x); }, (e: Error) => { if (live.current) setErr(e.message); });
    return () => { live.current = false; };
  }, [slug, ai]);

  const go = async () => {
    if (!v || busy) return;
    setBusy(true);
    setErr(null);
    setChanged(false);
    try {
      const r = await api.removeAi(slug, ai, removalBody(v, p));
      // It is done, so its Undo shows even when this window was closed meanwhile.
      onRemoved(r.removed);
    } catch (e) {
      if (!live.current) return;
      const fresh = (e as { body?: { removal?: AiRemoval | null } }).body?.removal;
      if (fresh) setV(fresh);
      if (fresh && fresh.version !== v.version) setChanged(true);
      else setErr((e as Error).message);
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const stays = `The ${app ?? SOFTWARE[ai]} app stays on this ${machine()}${signedIn ? ", signed in" : ""}, and you can add it back any time.`;
  const c = v && choices(v, p);
  const next = v?.next?.name ?? "";
  const who = (n: string | null | undefined) => n ? handleIn(v?.people ?? [], n) : null;
  const starter = c?.newDefault ?? null;
  return (
    <Modal title={v?.canRemove === false ? `${name} can't be removed` : `Remove ${name}?`} onClose={onClose} className="tp-sheet" focusDialog>
      {changed && <p className="tp-changed" role="status">Something changed while this was open. Check the choices again.</p>}
      {v && (v.canRemove
        ? <p className="tp-sub">{unused(v) && "No teammate, ticket or job uses it. "}All boards stop offering and using it. {stays}</p>
        : <p className="tp-sub">{v.why}</p>)}
      {!v && !err && <p className="tp-muted" role="status">Looking at what uses {name}…</p>}
      {v?.canRemove && c && (
        <div className="tp-gives">
          {v.teammates.length > 0 && <>
            <p className="tp-grp">Its teammates</p>
            <Some items={v.teammates}>{(m) => {
              const fate = fateOf(m, p), n = teammateNote(m, fate, next);
              return (
                <Line key={m.id} title={`@${m.handle}${m.hidden ? " (hidden)" : ""}`} note={n.text} warn={n.warn}>
                  <Select<Fate> ariaLabel={`What happens to @${m.handle}`} className="tp-to" value={fate} disabled={busy}
                    onChange={(f) => setP((x) => ({ ...x, fate: { ...x.fate, [m.id]: f } }))}
                    options={[{ value: "delete", label: "Delete" }, { value: "move", label: `Move to ${next}` }]} />
                </Line>
              );
            }}</Some>
          </>}
          {c.needsDefault && <>
            <p className="tp-grp">New default teammate</p>
            <Line title="Starts new tickets" note={c.defaults.length ? "From now on" : `Nobody else can: move a teammate to ${next} instead`}>
              {c.defaults.length > 0 && <TakerPick what="Starts new tickets" value={c.newDefault ?? undefined} takers={c.defaults} people={v.people} saved={saved} onPick={(d) => setP((x) => ({ ...x, default: d }))} />}
            </Line>
          </>}
          {c.items.length > 0 && <>
            <p className="tp-grp">Who takes over their work</p>
            <Some items={c.items}>{(i) => {
              const n = takeNote(i, c.items, who(c.takers[i.key]));
              return (
                <Line key={i.key} title={i.title} note={n.text} warn={n.warn}>
                  <TakerPick what={i.title} value={c.takers[i.key]} takers={i.takers} people={v.people} saved={saved} onPick={(t) => setP((x) => ({ ...x, takers: { ...x.takers, [i.key]: t } }))} />
                </Line>
              );
            }}</Some>
          </>}
          {v.tickets.length > 0 && <>
            <p className="tp-grp">Tickets without a teammate</p>
            <Some items={v.tickets}>{(t) => (
              <Line key={`${t.board}/${t.ticketId}`} title={t.title} warn={t.running}
                note={`${t.running ? "Working now: it stops, then " : "Goes to "}${starter ? `@${who(starter)}` : "the default teammate"}${t.running ? " carries on" : ""}`} />
            )}</Some>
          </>}
          {v.stays.length > 0 && <>
            <p className="tp-grp">Chats that stop</p>
            <Some items={v.stays}>{(t) => <Line key={`${t.board}/${t.ticketId}`} title={t.title} note={`Began in ${name}, so it can only go on once you add ${name} back`} />}</Some>
          </>}
          {v.claudeOnly.length > 0 && <>
            <p className="tp-grp">What only {name} can do stops</p>
            <ul className="air-only">{v.claudeOnly.map((x) => <li key={x}>{x}</li>)}</ul>
          </>}
        </div>
      )}
      <FormError>{err}</FormError>
      <div className="tp-foot">
        {v?.canRemove && <button type="button" className="btn danger" onClick={() => void go()} disabled={busy}>{busy ? "Removing…" : `Remove ${name}`}</button>}
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>{v?.canRemove === false ? "Close" : `Keep ${name}`}</button>
      </div>
    </Modal>
  );
}
