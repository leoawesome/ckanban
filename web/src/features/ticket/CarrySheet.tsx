// "Who carries on?": everyone who could take this desk over, the likely one first, each with how it knows the ticket or
// why it can't come now. One tap sits them down. Opened from the desk's bar, its sheet, and "Pick" on a board card (over
// the board, without opening the ticket). Where a run works now, the tap stops it first.
import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, NotStarted, showTicket, type Ticket } from "../../lib/api";
import type { DeskOption } from "../../lib/api/types/desk";
import { Modal } from "../../components/Modal";
import { ContinueOnOther } from "../../components/ContinueOnOther";
import { WarnIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { ticketProvider } from "../../hooks/useProviders";
import { useNow } from "../../hooks/useNow";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { chromeWaitText, chromeWhyText } from "../claudeAccounts/accountsText";
import { deskMate } from "../desk/desk";
import { OptionRow } from "../desk/rows";
import { allRest, at, backFirst, deskWho, losesLine, optionLine } from "./deskView";
import { useDeskOptions } from "./useDeskOptions";

/** How long a carry on waits for the stopped run to end. */
const STOP_WAIT_MS = 15_000, STOP_LOOK_MS = 400;

/** `who` sits down at the ticket's desk and starts. A run working now is stopped first. Throws the board's plain words. */
export async function carryOn(slug: string, ticket: Ticket, who: string): Promise<void> {
  if (ticket.running) {
    await api.stop(slug, ticket.id);
    const until = Date.now() + STOP_WAIT_MS;
    while (Date.now() < until && (await api.ticket(slug, ticket.id)).running) await new Promise((r) => setTimeout(r, STOP_LOOK_MS));
  }
  const r = await api.deskCarry(slug, ticket.id, who);
  showTicket(slug, r.ticket);
}

export function CarrySheet({ slug, ticket, boardAi, onClose }: { slug: string; ticket: Ticket; boardAi?: Ticket["provider"]; onClose: () => void }) {
  const ai = ticketProvider(ticket, { provider: boardAi });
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
  const lost = same ? losesLine(able[0])?.replace(`@${able[0].who} can't`, able.length === 1 ? `@${able[0].who} can't` : "They can't") : null;
  const row = (x: DeskOption) => (
    <OptionRow key={x.who} mate={deskMate(x.who, { ai: x.ai, saved })} off={x.canWork && !busy ? undefined : x.canWork ? (busy === x.who ? "Sits down…" : line(x)) : optionLine(x, now, who)}
      state={x.canWork ? "plain" : undefined} sub={line(x)} onPick={() => void act(x.who, () => carryOn(slug, ticket, x.who))} />
  );
  const line = (x: DeskOption) => `${optionLine(x, now, who)}${!same && x.loses.length ? `. Can't use ${x.loses.map((l) => (l === "chrome" ? "your Chrome" : "your Connections")).join(" or ")}` : ""}`;
  const chromeWait = chromeWaitText(ticket), chromeWhy = chromeWhyText(ticket.limit?.chromeWhy);
  const first = allRest(o) ? backFirst(o, who, now) : null;
  return overPage(
    <Modal title="Who carries on?" className="dk-sheet" focusDialog onClose={onClose}
      subtitle={`They read the ticket, the chat and the changes first. @${who} keeps a seat on the bench.`}>
      <div className="dk-sheet-body">
        {ticket.running && <p className="dk-note">@{who} is working. It stops first, and what it did so far stays.</p>}
        {chromeWait && <p className="dk-note">{chromeWait}.{chromeWhy ? ` ${chromeWhy}` : ""}</p>}
        {lost && <p className="dk-warn"><WarnIcon size={16} /><span>{lost}</span></p>}
        {!o && !error && <p className="muted">Looking who can come…</p>}
        {(err ?? error) && <p className="form-error" role="alert">{err ?? error}</p>}
        {o && allRest(o) && <p className="dk-note">Nobody can carry on now.{first ? ` ${first}` : ""}</p>}
        {list.map(row)}
        {o && !list.length && <p className="muted">There is nobody else at this board yet. Add a teammate in Team.</p>}
      </div>
      <div className="dk-foot">
        {picks && back && <button type="button" className="btn" disabled={!!busy} onClick={() => void act("wait", async () => { showTicket(slug, await api.deskWait(slug, ticket.id)); toast(`@${who} starts again at ${back}.`); })}>Wait, start again at {back}</button>}
        {rests && <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void act("try", async () => { showTicket(slug, await api.deskTryNow(slug, ticket.id)); })} title={`@${who} starts now; it rests again when its credit is still used up`}>Try @{who} now</button>}
        {rests && ticket.limit && <ContinueOnOther slug={slug} ticket={ticket} onError={setErr} className="btn ghost" />}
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
