import { useOwnerName } from "../../hooks/botNames";
// "Who carries on?": everyone who could take this desk over, the likely one first, each with how it knows the ticket or
// why it can't come now. One tap sits them down. Opened from the desk's bar, its sheet, and "Pick" on a board card (over
// the board, without opening the ticket).
import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, NotStarted, showTicket, type Ticket } from "../../lib/api";
import type { DeskOption } from "../../lib/api/types/desk";
import { Modal } from "../../components/Modal";
import { WarnIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { ticketProvider } from "../../hooks/useProviders";
import { useNow } from "../../hooks/useNow";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { OptionRow } from "../desk/rows";
import { allRest, at, backFirst, deskWho, losesLine, optionLine } from "./deskView";
import { useDeskOptions } from "./useDeskOptions";

import { deskLocked } from "./deskLock";

/** After a hand-over in Planning: the new teammate waits for Start work. */
export const handedOver = (handle: string) => `@${handle} has the ticket. It stays in Planning until you press Start work.`;

/** In Planning the server hands over without starting (the ticket stays there): say so. `handle`: the name shown. */
export async function carryOn(slug: string, ticket: Ticket, who: string, handle = who): Promise<void> {
  if (deskLocked(ticket)) throw new Error("Pause before switching teammates.");
  const r = await api.deskCarry(slug, ticket.id, who);
  showTicket(slug, r.ticket);
  if (r.ticket.status === "planning" && !r.ticket.running) toast(handedOver(handle));
}

export function CarrySheet({ slug, ticket, boardAi, onClose }: { slug: string; ticket: Ticket; boardAi?: Ticket["provider"]; onClose: () => void }) {
  const ai = ticketProvider(ticket, { provider: boardAi });
  const botName = useOwnerName();
  const who = deskWho(ticket, ai);
  const now = useNow(true);
  const saved = useSavedAvatars();
  const { options: o, error } = useDeskOptions(slug, ticket, true);
  const [busy, setBusy] = useState<string | null>(null);
  const going = useRef(false);
  const [err, setErr] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<unknown>) => {
    if (going.current) return;
    going.current = true;
    setBusy(key);
    setErr(null);
    try {
      await fn();
      onClose();
    } catch (e) {
      if (!(e instanceof NotStarted)) setErr((e as Error).message);
    } finally {
      going.current = false;
      setBusy(null);
    }
  };
  const rests = ticket.desk?.state === "rest" || ticket.desk?.state === "pick";
  const picks = ticket.desk?.state === "pick";
  const back = at(ticket.desk?.restsTill, now);
  const likely = o?.options.find((x) => x.who === o.likely);
  const list = o ? [...(likely ? [likely] : []), ...o.options.filter((x) => x !== likely)] : [];
  // One warning when nobody can do it; else each row says its own.
  const able = list.filter((x) => x.canWork);
  const same = able.length > 0 && able.every((x) => x.loses.join() === able[0].loses.join() && x.loses.length > 0);
  const lost = same ? losesLine(able[0], botName)?.replace(`@${botName(able[0].who)} can't`, able.length === 1 ? `@${botName(able[0].who)} can't` : "They can't") : null;
  const row = (x: DeskOption) => (
    <OptionRow key={x.who} mate={{ ...deskMate(x.who, { ai: x.ai, saved }), handle: botName(x.who) }} off={x.canWork && !busy ? undefined : x.canWork ? (busy === x.who ? "Sits down…" : line(x)) : optionLine(x, now, botName(who))}
      state={x.canWork ? "plain" : undefined} sub={line(x)} onPick={() => void act(x.who, () => carryOn(slug, ticket, x.who, botName(x.who)))} />
  );
  const line = (x: DeskOption) => `${optionLine(x, now, botName(who))}${!same && x.loses.length ? `. Can't use ${x.loses.map((l) => (l === "chrome" ? "your Chrome" : "your Connections")).join(" or ")}` : ""}`;
  const first = allRest(o) ? backFirst(o, who, now, botName) : null;
  if (deskLocked(ticket) || o?.running) return overPage(<Modal title="Who carries on?" onClose={onClose}><p>Pause before switching teammates.</p></Modal>);
  return overPage(
    <Modal title="Who carries on?" className="dk-sheet" focusDialog onClose={onClose}
      subtitle={!who ? "Choose a teammate to take this ticket." : `They read the ticket, the chat and the changes first. @${botName(who)} keeps a seat on the bench.`}>
      <div className="dk-sheet-body">
        {lost && <p className="dk-warn"><WarnIcon size={16} /><span>{lost}</span></p>}
        {!o && !error && <p className="muted">Looking who can come…</p>}
        {(err ?? error) && <p className="form-error" role="alert">{err ?? error}</p>}
        {o && allRest(o) && <p className="dk-note">Nobody can carry on now.{first ? ` ${first}` : ""}</p>}
        {list.map(row)}
        {o && !list.length && <p className="muted">There is nobody else at this board yet. Add a teammate in Team.</p>}
      </div>
      <div className="dk-foot">
        {picks && back && <button type="button" className="btn" disabled={!!busy} onClick={() => void act("wait", async () => { showTicket(slug, await api.deskWait(slug, ticket.id)); toast(`@${botName(who)} starts again at ${back}.`); })}>Wait, start again at {back}</button>}
        {rests && <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void act("try", async () => { showTicket(slug, await api.deskTryNow(slug, ticket.id)); })} title={`@${botName(who)} starts now; it rests again when its credit is still used up`}>Try @{botName(who)} now</button>}
        {ticket.limit?.auto && rests && <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void act("auto", () => api.limitAuto(slug, ticket.id, false))}>Don't start by itself</button>}
      </div>
    </Modal>,
  );
}

/** Draws a sheet over the whole page: a board card's transform and the panel's own box would hold it inside themselves.
 *  React still bubbles its presses to the card that opened it, so they stop here (keys don't: Escape closes the sheet). */
export function overPage(sheet: ReactNode) {
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return createPortal(<div className="dk-over" onClick={stop} onPointerDown={stop} onMouseDown={stop} onTouchStart={stop}>{sheet}</div>, document.body);
}
