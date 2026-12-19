// "Give Claude a first ticket": right after the first teammate sat down. Three ideas and a field; it can be left out.
// Started: its card, and the way to the board.
import { useId, useState } from "react";
import { ModalCancel, useFormDirty, useModalClose } from "../../components/Modal";
import { FormError } from "../../components/formParts";
import { api, type Ticket } from "../../lib/api";
import type { Teammate } from "../../lib/api/types/huddle";
import type { ProviderId } from "../../lib/models";
import { avatarFor, type AvatarLook } from "../avatar/avatarLook";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { DeskEdge } from "../desk/DeskEdge";
import { DeskFace } from "../desk/DeskFace";
import { clockTime } from "../usage/limitText";
import { AnimalHead, JoinStage, NamePlate } from "./JoinStage";
import { FIRST_IDEAS, ideaBody } from "./joinText";

export function FirstTicket({ slug, mate, look, also, onStarted, busy, setBusy }: {
  slug: string;
  mate: Teammate;
  look: AvatarLook;
  /** The second AI that joined too: it stays in the picture. */
  also: ProviderId | null;
  onStarted: (t: Ticket) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const close = useModalClose();
  const saved = useSavedAvatars();
  const fieldId = useId();
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [line, setLine] = useState<string | null>(null);
  useFormDirty(!ticket && !busy && !!text.trim());
  const till = !mate.canWork && mate.restsTill ? clockTime(mate.restsTill) : null;
  const start = async () => {
    const title = text.trim();
    if (!title || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const t = await api.createTicket(slug, { title, body: ideaBody(title), status: "ready", mode: "auto", teammate: mate.name });
      setTicket(t);
      setLine(null);
      onStarted(t);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const says = line ?? (ticket ? (mate.canWork ? "On it. I'll tell you when it's done." : "I'm on it as soon as I'm back.") : "Thank you! What should I do first?");
  return (
    <div className={`jn${ticket ? "" : " jn-ask"}`}>
      <JoinStage name={mate.label} look={look} says={says} onPat={setLine} working={!!ticket && mate.canWork} plate={<NamePlate value={mate.label} sub={`@${mate.name}`} readOnly />}>
        <span className="jn-step">All set</span>
        {also && <span className="jn-door in" aria-hidden="true"><span className="jn-door-face"><AnimalHead animal={avatarFor(also, saved).animal} /></span></span>}
      </JoinStage>
      <section className="jn-side">
        {ticket ? (
          <>
            <div className="jn-in">
              <div className="jn-head" role="status">
                <h1>{mate.canWork ? "Your first ticket is running" : "Your first ticket is waiting"}</h1>
                <p className="muted">This is its card on the board. You can close this page, the work goes on.</p>
              </div>
              <div className="jn-card">
                <b>{ticket.title}</b>
                <span><DeskFace mate={{ handle: mate.name, look }} state={mate.canWork ? "working" : "resting"} size={24} still />
                  <span><b>@{mate.name}</b> {mate.canWork ? "is working, just started" : till ? `is resting, starts at ${till}` : "starts by itself once it can"}</span></span>
                <DeskEdge size="thin" still kind={mate.canWork ? "working" : "resting"} steps={1} />
              </div>
            </div>
            <div className="jn-foot"><button type="button" className="btn primary" autoFocus onClick={close}>Go to the board</button></div>
          </>
        ) : (
          <form className="jn-form" onSubmit={(e) => { e.preventDefault(); void start(); }}>
            <div className="jn-in">
              <div className="jn-head">
                <h1>Give {mate.label} a first ticket</h1>
                <p className="muted">Pick one or write your own.</p>
              </div>
              <div className="jn-ideas" role="group" aria-label="Ideas">
                {FIRST_IDEAS.map(({ title }) => <button key={title} disabled={busy} type="button" className="btn" aria-pressed={text === title} onClick={() => setText(title)}>{title}</button>)}
              </div>
              <div className="jn-field">
                <label htmlFor={fieldId}>What should be done?</label>
                <input id={fieldId} disabled={busy} value={text} maxLength={300} placeholder="Fix the typo on the start page" onChange={(e) => setText(e.target.value)} />
              </div>
              <FormError>{err}</FormError>
            </div>
            <div className="jn-foot">
              <button type="submit" className="btn primary" disabled={busy || !text.trim()}>{busy ? "Starting…" : "Start"}</button>
              <ModalCancel label="Go to the board" disabled={busy} />
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
