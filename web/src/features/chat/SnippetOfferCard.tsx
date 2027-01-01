import { useId, useRef, useState } from "react";
import { api, type SnippetOffer as Offer } from "../../lib/api";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });

/**
 * "Save these steps?" after a finishing reply: the user asked for the same way of working on an earlier ticket
 * (propose_snippet; the ticket's `snippetOffer`). Only Save snippet saves it, for all boards. A refused name (taken, or
 * not allowed) opens a field here to change it. Not now hides the card for good.
 */
export function SnippetOfferCard({ slug, ticketId, offer, onAnswer, onError }: {
  slug?: string;
  ticketId?: string;
  /** Without `earlierTitle` in a teammate's chat, which offers it for its own reasons. */
  offer: Pick<Offer, "state" | "name" | "text"> & Partial<Offer>;
  /** In a teammate's chat: saves it, or puts it away. */
  onAnswer?: (state: "saved" | "dismissed", name: string) => Promise<unknown>;
  onError: (msg: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"saved" | "dismissed" | null>(null);
  // Null until the server refused a name: then what the field holds, and why.
  const [name, setName] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const id = useId();
  // A damaged ticket file may hold anything here: no card rather than a broken page.
  if (offer.state === "dismissed" || typeof offer.name !== "string" || typeof offer.text !== "string") return null;

  const answer = async (state: "saved" | "dismissed") => {
    // A ref too: a double click comes before the buttons are drawn as disabled.
    if (sending.current) return;
    sending.current = true;
    setBusy(state);
    setProblem("");
    try {
      if (onAnswer) await onAnswer(state, (name ?? offer.name).trim().replace(/^@/, ""));
      else await api.answerSnippetOffer(slug!, ticketId!, state === "saved" ? { state, name: name ?? offer.name } : { state });
    } catch (e) {
      const m = (e as Error).message;
      if (state === "saved" && /^(@\S+ already exists|name )/.test(m)) {
        setName(name ?? offer.name);
        setProblem(m.startsWith("@") ? `${m}. Choose another name.` : `${m[0].toUpperCase()}${m.slice(1)}.`);
        requestAnimationFrame(() => field.current?.focus());
      } else onError(m);
    } finally {
      sending.current = false;
      setBusy(null);
    }
  };

  const saved = offer.state === "saved";
  return (
    <section className={`proposal snippet-offer${saved ? " applied" : ""}`} aria-labelledby={`${id}-t`}>
      <div className="snippet-offer-head" role="status">
        <span className="proposal-tag" id={`${id}-t`}>{saved ? "Saved" : "Save these steps?"}</span>
        <div className="proposal-title">@{offer.name}</div>
        <p>{saved ? `Type @${offer.name} in any new ticket to use it.` : !offer.earlierTitle ? `Then @${offer.name} puts them into any new ticket.` : `You asked for the same steps in "${offer.earlierTitle}"${offer.earlierAt ? ` on ${day(offer.earlierAt)}` : ""}.`}</p>
      </div>
      {!saved && (
        <>
          {name !== null && (
            <form className="field" onSubmit={(e) => { e.preventDefault(); void answer("saved"); }}>
              <label className="field-label" htmlFor={`${id}-n`}>Snippet name</label>
              <input ref={field} id={`${id}-n`} className="mono" value={name} disabled={!!busy} maxLength={41} spellCheck={false} autoCapitalize="none" autoComplete="off"
                aria-invalid={!!problem} aria-describedby={problem ? `${id}-e` : undefined} onChange={(e) => { setName(e.target.value); setProblem(""); }} />
              {problem && <div className="field-error" id={`${id}-e`} role="alert">{problem}</div>}
            </form>
          )}
          <div className="snippet-offer-steps" id={`${id}-s`} hidden={!open}>{offer.text}</div>
          <div className="proposal-actions">
            <button className="btn primary" disabled={!!busy || name?.trim() === ""} onClick={() => void answer("saved")}>{busy === "saved" ? "Saving…" : "Save snippet"}</button>
            <button className="btn" aria-expanded={open} aria-controls={`${id}-s`} onClick={() => setOpen(!open)}>{open ? "Hide steps" : "Show steps"}</button>
            <button className="btn ghost" disabled={!!busy} onClick={() => void answer("dismissed")}>Not now</button>
          </div>
        </>
      )}
    </section>
  );
}
