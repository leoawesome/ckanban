import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api, safeHref, type SendCard as Card, type Ticket } from "../../lib/api";
import { showTicket } from "../../lib/api/request";
import { sentTime } from "../../lib/time";
import { CheckIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { SendAttachments } from "./SendAttachments";
import type { Listing } from "./sendFiles";
import { askCard, asksUser, canAlways, finishCardAsk, placeTime, secondsLeft, setCardDraft, unsure, useCardAsk, useCardDrafts } from "./sendCards";

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The field he types in while a new message makes the chat draw its card again, in another place: the cursor goes along. */
let typing: { id: string; from: number; to: number } | null = null;

/**
 * A message an AI has ready for someone else (offer_message; the ticket's `sendCards`). Only the user's Send lets it
 * go, exactly as the card shows it; for 10 seconds Undo takes it back. The AI then sends it and says how it went.
 * Once sent, the card is one line.
 */
export function SendCard({ slug, ticket, card: c, running, outputs, chat: inChat, onShow, onOpenFile, onError }: {
  slug: string;
  ticket: Pick<Ticket, "id" | "outputDir">;
  card: Card;
  /** The teammate whose own chat it is in (the Chat page): its presses go there, and `ticket` only names that chat. */
  chat?: string;
  running: boolean;
  /** This ticket's Outputs, to show the files that go out (SendAttachments.tsx). */
  outputs: Listing;
  /** An alert or Check asked for this card: the chat brings it into view. */
  onShow: (card: HTMLElement) => void;
  onOpenFile: (path: string, of: string) => void;
  onError: (msg: string) => void;
}) {
  const phone = usePhone();
  const draft = useCardDrafts()[c.id] ?? {};
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);
  const box = useRef<HTMLElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const id = useId();
  useNow(c.state === "counting" ? "second" : false);
  const check = unsure(c, running);
  const open = asksUser(c) || check;
  const editing = asksUser(c) && draft.text !== undefined;

  // An alert's tap, or Check: this card comes into view, after Edit with its text open to change.
  const asked = useCardAsk();
  useEffect(() => {
    if (!asked || asked.card !== c.id || asked.ticket !== ticket.id || asked.board !== slug) return;
    finishCardAsk();
    const edit = asked.edit && asksUser(c);
    if (edit && draft.text === undefined) setCardDraft(c.id, { text: c.text, version: c.version, placedAt: placeTime(c) });
    // After the chat's own first scroll to its end.
    setTimeout(() => {
      const el = box.current;
      if (!el) return;
      el.classList.add("attn-flash");
      setTimeout(() => el.classList.remove("attn-flash"), 2200);
      onShow(el);
      if (edit) field.current?.focus({ preventScroll: true });
      else if (asked.focus) editButton.current?.focus({ preventScroll: true });
    }, 120);
  }, [asked, c.id, ticket.id, slug]);

  useLayoutEffect(() => {
    if (typing?.id === c.id && field.current) {
      field.current.focus({ preventScroll: true });
      field.current.setSelectionRange(typing.from, typing.to);
    }
    return () => {
      const el = field.current;
      if (!el || document.activeElement !== el) return;
      typing = { id: c.id, from: el.selectionStart, to: el.selectionEnd };
      // Only for a card drawn again at once, not one he comes back to later.
      queueMicrotask(() => { typing = null; });
    };
  }, [c.id]);

  // The field is as tall as its text.
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [draft.text, editing]);

  // Changed while its text was open: once that closes, the card goes down to the reply that changed it. He goes along.
  const moves = editing && draft.placedAt !== undefined && draft.placedAt !== placeTime(c);
  const follow = () => { if (moves) askCard({ board: slug, ticket: ticket.id, card: c.id, edit: false, focus: true }); };

  const act = async (what: () => Promise<{ ticket: Ticket } | Card>) => {
    // A ref too: a double tap comes before the buttons are drawn as disabled.
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    try {
      const r = await what();
      if ("ticket" in r) showTicket(slug, r.ticket);
      setCardDraft(c.id, null);
      follow();
    } catch (e) {
      onError(reason(e));
    } finally {
      acting.current = false;
      setBusy(false);
    }
  };
  const send = () => act(() => {
    const body = { version: c.version, via: phone ? "phone" as const : "ticket" as const, ...(editing ? { text: draft.text } : {}), ...(draft.always && canAlways(c) ? { always: true } : {}) };
    return inChat ? api.sendPageMessage(inChat, c.id, body) : api.sendMessage(slug, ticket.id, c.id, body);
  });
  const answer = (what: "undo" | "dismiss" | "restore") => () => void act(() => (inChat ? api.answerPageMessage(inChat, c.id, what) : api.answerMessage(slug, ticket.id, c.id, what)));
  const startEdit = () => {
    setCardDraft(c.id, { text: c.text, version: c.version, placedAt: placeTime(c) });
    requestAnimationFrame(() => field.current?.focus());
  };
  const stopEdit = () => {
    setCardDraft(c.id, { text: undefined, version: undefined, placedAt: undefined });
    follow();
    requestAnimationFrame(() => editButton.current?.focus());
  };

  const link = (url: string | undefined, words: string) => safeHref(url) && <a className="send-link" href={safeHref(url)} target="_blank" rel="noreferrer">{words}</a>;

  if (c.state === "sent") {
    const at = sentTime(c.sentAt ?? c.at);
    return (
      <section ref={box} data-send-card={c.id} className="send-card done" aria-label={`Message sent to ${c.to}`}>
        <div className="send-line">
          <span className="send-ok"><CheckIcon size={14} aria-hidden /> Sent to {c.to}</span>
          <span className="send-meta" title={at.title}>{c.where}, {at.text}{c.alwaysAdded ? " · next status replies go out without asking" : c.via === "always" ? " · always OK" : ""}</span>
          {link(c.sentLink ?? c.link, "Open")}
        </div>
        {c.sentText && (
          <div className="send-note warn">
            <b>This is not the text you approved.</b> What went out:
            <div className="send-text">{c.sentText}</div>
          </div>
        )}
      </section>
    );
  }

  const left = secondsLeft(c.goAt, Date.now());
  const title = c.state === "counting" ? `Sending to ${c.to}`
    : check ? `Did it reach ${c.to}?`
    : c.state === "approved" ? `Sending to ${c.to}`
    : c.state === "failed" ? `Not sent to ${c.to}`
    : c.state === "dismissed" ? "Not sent"
    : `Send to ${c.to}?`;
  const meta: ReactNode[] = [c.where, c.place, c.about].filter(Boolean);
  const chat = link(c.link, "Open the chat");
  // Changed under an open field: what the user typed stays, and the card says it.
  const moved = editing && draft.version !== undefined && draft.version !== c.version;
  return (
    <section ref={box} data-send-card={c.id} className={`proposal send-card${open ? "" : " done"}`} aria-labelledby={`${id}-t`} aria-busy={busy}>
      <div className="send-head">
        <div className="proposal-title" id={`${id}-t`} role="status">{title}</div>
        <div className="send-meta">{meta.join(" · ")}{chat && <>{meta.length > 0 && " · "}{chat}</>}</div>
      </div>
      {c.stopped && open && <div className="send-note warn">This is not the text you approved, so it was not sent. Send it if it is OK.</div>}
      {c.state === "failed" && c.error && <div className="send-note err" role="alert">{c.error}</div>}
      {check && <div className="send-note warn">You approved it, but nobody said if it went out. Look in the chat before you send it again.</div>}
      {editing ? (
        <div className="send-edit">
          <label className="sr-only" htmlFor={`${id}-e`}>Message to {c.to}</label>
          <textarea ref={field} id={`${id}-e`} value={draft.text} disabled={busy} maxLength={20_000} aria-describedby={moved ? `${id}-m` : undefined}
            onChange={(e) => setCardDraft(c.id, { text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || draft.text !== c.text) return;
              e.stopPropagation();
              stopEdit();
            }} />
          {moved && <div className="send-note warn" id={`${id}-m`} role="alert">The message changed while you were typing. Your text is what goes out. Cancel shows the new one.</div>}
        </div>
      ) : <div className="send-text">{c.text}</div>}
      <SendAttachments slug={slug} ticket={ticket} card={c} outputs={outputs} onOpen={onOpenFile} />
      {c.state === "waiting" && canAlways(c) && (
        <label className="send-always">
          <input type="checkbox" checked={!!draft.always} disabled={busy} onChange={(e) => setCardDraft(c.id, { always: e.target.checked })} />
          Always OK for status replies in this thread
        </label>
      )}
      <div className="proposal-actions">
        {c.state === "counting" ? <>
          <span className="send-meta send-count">{left > 0 ? `Goes out in ${left} s` : "Going out now"}</span>
          <button type="button" className="btn" disabled={busy} onClick={answer("undo")}>Undo</button>
        </> : c.state === "dismissed" ? <button type="button" className="btn" disabled={busy} onClick={answer("restore")}>Bring it back</button>
          : c.state === "approved" && !check ? <span className="send-meta">On its way</span>
          : editing ? <>
            <button type="button" className="btn primary" disabled={busy || !draft.text?.trim()} onClick={() => void send()}>Send this</button>
            <button type="button" className="btn ghost" disabled={busy} onClick={stopEdit}>Cancel</button>
          </> : <>
            <button type="button" className="btn primary" disabled={busy} onClick={() => void send()}>{check || c.state === "failed" ? "Send again" : "Send"}</button>
            {!check && <button ref={editButton} type="button" className="btn" disabled={busy} onClick={startEdit}>Edit</button>}
            <button type="button" className="btn ghost" disabled={busy} onClick={answer("dismiss")}>{check ? "Close" : "Not now"}</button>
          </>}
      </div>
    </section>
  );
}

/** Under the last waiting card when there are more: one tap sends each as its card shows it. Not while one is being edited. */
export function SendAll({ slug, ticketId, chat, cards, onError }: { slug: string; ticketId: string; chat?: string; cards: readonly Card[]; onError: (msg: string) => void }) {
  const phone = usePhone();
  const drafts = useCardDrafts();
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);
  const waiting = cards.filter((c) => c.state === "waiting");
  if (waiting.length < 2 && !busy || waiting.some((c) => drafts[c.id]?.text !== undefined)) return null;
  const sendAll = async () => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    const failed: string[] = [];
    let ticket: Ticket | null = null;
    // One after the other: each is its own yes, and one that changed meanwhile doesn't stop the rest.
    for (const c of waiting) {
      try {
        const body = { version: c.version, via: phone ? "phone" as const : "ticket" as const, ...(drafts[c.id]?.always && canAlways(c) ? { always: true } : {}) };
        if (chat) await api.sendPageMessage(chat, c.id, body);
        else ticket = (await api.sendMessage(slug, ticketId, c.id, body)).ticket;
        setCardDraft(c.id, null);
      } catch (e) {
        failed.push(`${c.to}: ${reason(e)}`);
      }
    }
    if (ticket) showTicket(slug, ticket);
    if (failed.length) onError(failed.join(" "));
    acting.current = false;
    setBusy(false);
  };
  return (
    <div className="send-all">
      <span>{waiting.length} messages are ready</span>
      <button type="button" className="btn" disabled={busy} onClick={() => void sendAll()}>{busy ? "Sending…" : waiting.length === 2 ? "Send both" : `Send all ${waiting.length}`}</button>
    </div>
  );
}
