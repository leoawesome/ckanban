import { Fragment, useState } from "react";
import { CloseIcon } from "../../components/icons";
import { tapFailed } from "../../components/tapFailed";
import { toast } from "../../components/toast";
import { type ShareView } from "../../lib/api";
import { photosInWords } from "../../lib/attachText";
import { PersonFace } from "./PersonFace";
import { WhyWaits } from "./PersonMessage";
import { joinSaid, sendWords, sendableHere } from "./shareText";
import { answerJoin, useCardsSeen, useShares } from "./store";
import { useShareActions } from "./useShareActions";

/** Closed with ×: these messages wait on their card, the banner comes back for a newer one. */
const closed = new Set<string>();

/**
 * What a person needs an answer to now, floating over the page: someone wants to join (any page), someone waits for the
 * user (where the ticket's card isn't in view). One at a time, joins first. ticket: the open ticket it floats over.
 */
export function ShareBanner({ ticket, onOpen }: { ticket?: { slug: string; id: string }; onOpen: (slug: string, ticketId: string) => void }) {
  const { shares } = useShares();
  const seen = useCardsSeen();
  const [, redraw] = useState(0);
  const at = (s: ShareView) => s.profile === ticket?.slug && s.ticketId === ticket.id;
  const joins = shares.flatMap((s) => s.joins.map((j) => ({ s, j }))).sort((a, b) => a.j.at.localeCompare(b.j.at));
  if (joins[0]) return <Join key={joins[0].j.id} share={joins[0].s} join={joins[0].j} here={at(joins[0].s)} />;
  const waits = shares.find((s) => s.waiting.length && !at(s) && (ticket || !seen.has(s.id)) && s.waiting.some((m) => !closed.has(m.id)));
  if (!waits) return null;
  return <Waits key={waits.id} share={waits} onOpen={() => onOpen(waits.profile, waits.ticketId)}
    onClose={() => { for (const m of waits.waiting) closed.add(m.id); redraw((n) => n + 1); }} />;
}

function Join({ share: s, join, here }: { share: ShareView; join: ShareView["joins"][number]; here: boolean }) {
  const [busy, setBusy] = useState(false);
  const answer = async (a: "let-in" | "not-now") => {
    setBusy(true);
    try {
      await answerJoin(s, join.id, join.name, a);
      toast(...joinSaid(join.name, a));
    } catch (e) {
      tapFailed(e, `answer ${join.name}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="share-float" aria-label={`${join.name} wants to join`}>
      <PersonFace name={join.name} color={0} size={36} />
      <div className="share-float-text" role="status">
        <span className="share-float-head"><b>{join.name} wants to join</b>{!here && <span className="ticket-name">{s.title}</span>}</span>
        <span>{here && "Opened your link just now. "}Once in, they see everything on this ticket.</span>
      </div>
      <div className="share-float-acts">
        <button type="button" className="btn" disabled={busy} onClick={() => void answer("not-now")}>Not now</button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void answer("let-in")}>Let in</button>
      </div>
    </section>
  );
}

function Waits({ share: s, onOpen, onClose }: { share: ShareView; onOpen: () => void; onClose: () => void }) {
  const ai = s.ai ? `@${s.ai}` : "your teammate";
  const { busy, send } = useShareActions(s.profile, s.ticketId, ai);
  const here = sendableHere(s.waiting);
  const first = s.waiting[0];
  const names = new Set(s.waiting.map((m) => m.name));
  const title = names.size > 1 ? `${names.size} people are waiting for you` : `${first.name} is waiting for you`;
  return (
    <section className="share-float closes" aria-label={title}>
      <PersonFace name={first.name} color={first.color} size={36} />
      <div className="share-float-text" role="status">
        <span className="share-float-head"><b>{title}</b><span className="ticket-name">{s.title}</span></span>
        {(here ?? [first]).map((m) => <Fragment key={m.id}><span className={`said${here ? "" : " cut"}`}>{names.size > 1 && <b>{m.name}: </b>}{photosInWords(m.text)}</span><WhyWaits m={m} /></Fragment>)}
      </div>
      <div className="share-float-acts">
        <button type="button" className={`btn${here ? "" : " primary"}`} onClick={onOpen}>Open</button>
        {here && <button type="button" className="btn primary" disabled={busy} onClick={() => void send(here, "banner")}>{sendWords(here.length, ai)}</button>}
      </div>
      <button type="button" className="icon-btn" aria-label="Close, and keep it waiting" onClick={onClose}><CloseIcon size={16} aria-hidden /></button>
    </section>
  );
}
