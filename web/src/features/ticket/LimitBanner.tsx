// The drawer's banner for a ticket paused at its usage limit. When another AI is set up it offers "Continue on Codex"
// (one button per AI, HandoffButtons), "Continue on B" when another Claude account has usage left (ContinueOnOther)
// and "Wait for 16:40"; Details holds the explanation and the old choices (Continue now, auto-continue). With no other AI set up it is the plain one-line WaitBanner. Its ✕ hides it
// for this limit hit (limitDismiss.ts), also after a reload; the next hit shows it again.
import { useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { ContinueHint, ContinueOnOther, LimitActions } from "../../components/LimitActions";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { AI_NAMES } from "../../lib/models";
import { HandoffButtons, useHandoffInfo } from "../usage/HandoffButtons";
import { autoStaysLine, handoffChoices, handoffIntro, pausedTitle, waitLabel } from "../usage/handoffText";
import { clockTime, limitAi, limitLabel } from "../usage/limitText";
import { DismissX, WaitBanner } from "./DrawerParts";
import { dismissLimit, isLimitDismissed, limitDismissKey } from "./limitDismiss";

/** Whether this ticket's limit banner was closed for its current limit hit, and the ✕'s handler. */
function useLimitDismissed(slug: string, ticket: Ticket): [boolean, () => void] {
  const key = limitDismissKey(slug, ticket);
  const [closed, setClosed] = useState<string | null>(null);
  const hidden = closed === key || isLimitDismissed(key);
  return [hidden, () => {
    dismissLimit(key);
    setClosed(key);
  }];
}

export function LimitBanner({ slug, ticket, chromeLine, details, onError }: {
  slug: string; ticket: Ticket;
  /** The wait on Chrome's Claude account ("Waiting for A, Chrome's account · starts 16:40"), or null. */
  chromeLine: string | null;
  details: React.ReactNode;
  onError: (msg: string) => void;
}) {
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const key = `${ticket.limit?.resetAt ?? ""}|${ticket.outcome}|${ticket.provider ?? ""}|${ticket.conversationProvider ?? ""}|${ticket.limit?.account ?? ""}`;
  const info = useHandoffInfo(slug, ticket.id, true, key);
  const [hidden, dismiss] = useLimitDismissed(slug, ticket);
  if (hidden) return null;
  if (!handoffChoices(info).length) {
    return <WaitBanner line={chromeLine ?? limitLabel(ticket)} details={details} onDismiss={dismiss}
      actions={(o) => <LimitActions slug={slug} ticket={ticket} onError={onError} small secondary={o} />} />;
  }
  const ai = limitAi(ticket);
  const resetAt = ticket.limit?.resetAt ?? null;
  const wait = async () => {
    setBusy(true);
    try {
      if (!ticket.limit?.auto) await api.limitAuto(slug, ticket.id, true);
      toast(`It carries on with ${AI_NAMES[ai]} at ${clockTime(resetAt!)}.`);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // A wait on Chrome's Claude account keeps its own words.
  const title = chromeLine ?? pausedTitle(ai);
  return (
    <div className="banner warn inline handoff-banner closable" role="status">
      <span className="limit-line">
        <strong>{title}</strong>
        <button className="link-btn limit-details" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? "Less" : "Details"}</button>
      </span>
      <DismissX onClick={dismiss} />
      <p className="handoff-intro">{handoffIntro(ai, resetAt, phone)}</p>
      <div className="handoff-actions" onKeyDown={(e) => e.stopPropagation()}>
        <HandoffButtons slug={slug} ticketId={ticket.id} info={info} primary small={!phone} onError={onError} />
        <ContinueOnOther slug={slug} ticket={ticket} onError={onError} className={`btn${phone ? "" : " small"} handoff-btn`} hint={false} />
        {resetAt && (
          <button type="button" className={`btn${phone ? "" : " small"} handoff-btn`} disabled={busy} onClick={() => void wait()}
            title={ticket.limit?.auto ? `Stay on ${AI_NAMES[ai]}: it carries on by itself after the reset` : `Turn on auto-continue: ${AI_NAMES[ai]} carries on after the reset`}>
            {waitLabel(resetAt)}
          </button>
        )}
        <ContinueHint ticket={ticket} />
      </div>
      {!phone && resetAt && ticket.limit?.auto && <span className="handoff-more">{autoStaysLine(resetAt)}</span>}
      {open && (
        <div className="limit-more">
          {details}
          <LimitActions slug={slug} ticket={ticket} onError={onError} small={!phone} plain other={false} />
        </div>
      )}
    </div>
  );
}
