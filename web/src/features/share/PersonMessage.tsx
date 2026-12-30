// How a person's words look in a ticket's chat, on both sides of a shared ticket. Their text is plain: never Markdown, a
// card, a button or a picture from elsewhere.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CheckIcon, FileTextIcon, ShieldCheckIcon } from "../../components/icons";
import { AttachmentChips } from "../../components/AttachmentChips";
import type { ShareMessage } from "../../lib/api";
import { useImageField } from "../../lib/imageLabels";
import { swapHolder } from "../../lib/imageText";
import { fullTime, timeAgo } from "../../lib/time";
import { Turn } from "../chat/ConvTurn";
import { QuestionPhotos } from "../ticket/QuestionPhotos";
import { PersonFace, personColor } from "./PersonFace";
import { CHANGE_TITLE, CHANGE_YES, changes, sendWords, whyWaits } from "./shareText";
import { linkParts, sharedFile, withPictures } from "./shareRows";
import type { ShareActions } from "./useShareActions";

/** Their words, and the board's own pictures that a form's answers have in them (nothing else of Markdown means anything). */
export function PersonText({ text }: { text: string }) {
  if (!text) return null;
  return <div className="person-text">{withPictures(text).map((part, n) => (typeof part === "string"
    ? linkParts(part).map((p, i) => (p.href ? <a key={`${n}-${i}`} href={p.href} target="_blank" rel="noreferrer noopener nofollow">{p.text}</a> : p.text))
    : <QuestionPhotos key={n} photos={part} label="Pictures in the answer" />))}</div>;
}

export function PersonFiles({ files }: { files: readonly string[] }) {
  const list = files.flatMap((f) => sharedFile(f) ?? []);
  if (!list.length) return null;
  return (
    <div className="person-files">
      {list.map((f) => f.picture
        ? <a key={f.href} className="person-photo" href={f.href} target="_blank" rel="noreferrer" title={f.name}><img src={f.href} alt={f.name} loading="lazy" /></a>
        : <a key={f.href} className="person-file" href={f.href} target="_blank" rel="noreferrer"><FileTextIcon size={16} aria-hidden /> <span>{f.name}</span></a>)}
    </div>
  );
}

/** Someone's message, on the left in their colour. */
export function PersonTurn({ from, at, sub, text, files, body, children }: {
  from: { name: string; color: number | "owner" };
  at: string;
  sub?: ReactNode;
  text: string;
  files: readonly string[];
  /** The board's own drawing of the words, only for the owner's: never a person's. */
  body?: ReactNode;
  /** Under the bubble: its buttons, or how it went. */
  children?: ReactNode;
}) {
  return (<>
    <Turn start at={at} name={from.name} sub={sub} className="peer-turn person-turn" style={{ "--peer": personColor(from.color) } as CSSProperties}
      avatar={<span className="turn-av person"><PersonFace name={from.name} color={from.color} size={28} /></span>}>
      <div className="peer-bubble">{body}<PersonText text={text} /><PersonFiles files={files} /></div>
    </Turn>
    {children}
  </>);
}

/** The reader's own message, on the right, with one line about it. */
export function OwnBubble({ m, note, children }: { m: Pick<ShareMessage, "at" | "text" | "files">; note: ReactNode; children?: ReactNode }) {
  return (
    <div className="me-wrap user-msg person-own">
      <div className="conv-msg user"><PersonText text={m.text} /><PersonFiles files={m.files} /></div>
      <div className="person-note"><span>{note}</span><time dateTime={m.at} title={fullTime(m.at)}>{timeAgo(m.at)}</time></div>
      {children}
    </div>
  );
}

/** What the owner decided and what the person wants instead. */
function ChangeFacts({ m }: { m: ShareMessage }) {
  const c = changes(m);
  return c && <dl className="change-facts"><dt>You decided</dt><dd>{c.decided}</dd><dt>{m.name} wants</dt><dd>{c.wants}</dd></dl>;
}

/** Why a checked message waits for the owner, beside its words: in the chat, on the card and in the banner. */
export function WhyWaits({ m }: { m: ShareMessage }) {
  if (changes(m)) return <div className="change-why"><b>{CHANGE_TITLE}</b><ChangeFacts m={m} /></div>;
  const why = whyWaits(m);
  return why && <span className="person-note why"><ShieldCheckIcon size={14} aria-hidden /><span>{why}</span></span>;
}

/** What the owner opened to change, kept while the chat draws the message elsewhere. */
const drafts = new Map<string, string>();

/** A message on the owner's side: theirs to pass on, change or leave. */
export function OwnerMessage({ m, all, ai, actions }: { m: ShareMessage; all?: ShareMessage[]; ai: string; /** null: shared too long ago to send anything. */ actions: ShareActions | null }) {
  const [draft, setDraft] = useState<string | null>(() => drafts.get(m.id) ?? null);
  const field = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const keep = (v: string | null) => {
    if (v === null) drafts.delete(m.id);
    else drafts.set(m.id, v);
    setDraft(v);
  };
  // A form's answers can have pictures in them: the box shows a label for each, with its tile under it.
  const pictures = { remove: (token: string) => { if (draft !== null) keep(swapHolder(draft, token, "", 0, 0).value); } };
  const words = useImageField(draft ?? "", field, pictures);
  const editing = !!actions && m.state === "waiting" && draft !== null;
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [draft, editing]);
  // Its check ended while the owner was changing it: their words count, so it comes back.
  const checking = m.state === "waiting" && m.check?.state === "checking";
  const cut = useRef(false);
  useEffect(() => {
    if (cut.current && m.state === "counting" && m.check?.state === "fine") void actions?.undo(m.id);
    cut.current = editing && checking;
  }, [editing, checking, m.state]);
  if (m.from === "owner") return <OwnBubble m={m} note={`Only for ${m.toName ?? "them"}, not for ${ai}`} />;
  const from = { name: m.name, color: m.color };
  const sub = m.state === "direct" ? (m.to === "owner" ? "only for you" : `only for ${m.toName ?? "someone else"}`) : m.form ? "answers the questions" : undefined;
  if (!actions) {
    const unsent = m.state === "waiting" || m.state === "skipped";
    return <PersonTurn from={from} at={m.at} sub={sub} text={m.sentText ?? m.text} files={m.files}>{unsent && <div className="person-acts"><span className="person-note">Not sent to {ai}</span></div>}</PersonTurn>;
  }
  const { busy, send, skip, undo } = actions;
  if (editing) {
    const edited = draft.trim();
    return (<>
      <Turn start at={m.at} name={m.name} sub={sub} className="peer-turn person-turn" style={{ "--peer": personColor(m.color) } as CSSProperties}
        avatar={<span className="turn-av person"><PersonFace name={m.name} color={m.color} size={28} /></span>}>
        <textarea ref={field} className="person-edit" aria-label={`${m.name}'s message`} value={words.text} maxLength={20_000} disabled={busy}
          onChange={(e) => keep(words.read(e.target.value))}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || draft !== m.text) return;
            e.stopPropagation();
            keep(null);
          }} />
        <AttachmentChips text={draft} images={pictures} locked={busy} />
        <PersonFiles files={m.files} />
      </Turn>
      <div className="person-acts">
        <button type="button" className="btn primary" disabled={busy || (!edited && !m.files.length)}
          onClick={() => void send([m], "ticket", edited === m.text ? undefined : edited).then((ok) => { if (ok) keep(null); })}>{sendWords(1, ai)}</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={() => { keep(null); requestAnimationFrame(() => editButton.current?.focus()); }}>Cancel</button>
      </div>
    </>);
  }
  const change = !!changes(m);
  const buttons = (
    <div className={change ? "change-acts" : "person-acts"}>
      <button type="button" className={`btn${all && !change ? "" : " primary"}`} disabled={busy} onClick={() => void send([m], "ticket")}>{change ? CHANGE_YES : sendWords(1, ai)}</button>
      <button ref={editButton} type="button" className="btn" disabled={busy} onClick={() => { keep(m.text); requestAnimationFrame(() => field.current?.focus()); }}>Edit</button>
      <button type="button" className="btn ghost" disabled={busy} onClick={() => void skip(m.id)}>{change ? "Keep mine" : "Skip"}</button>
      {all && <button type="button" className={`btn${change ? "" : " primary"}`} disabled={busy} onClick={() => void send(all, "ticket")}>{sendWords(all.length, ai)}</button>}
    </div>
  );
  return (
    <PersonTurn from={from} at={m.at} sub={sub} text={m.sentText ?? m.text} files={m.files}>
      {m.state === "waiting" && change ? (
        <section className="change-ask" aria-label={CHANGE_TITLE}><div role="status"><b>{CHANGE_TITLE}</b><ChangeFacts m={m} /></div>{buttons}</section>
      ) : m.state === "waiting" ? (<>
        {m.check && m.check.state !== "fine" && (
          <div className="person-acts why" role="status">
            {checking ? <span className="person-note why"><span className="spinner" aria-hidden /><span>Checking the message</span></span> : <WhyWaits m={m} />}
          </div>
        )}
        {buttons}
      </>
      ) : m.state === "skipped" ? (
        <div className="person-acts"><span className="person-note">Not sent to {ai}</span>
          <button type="button" className="btn ghost" disabled={busy} onClick={() => void send([m], "ticket")}>Send after all</button></div>
      ) : m.state === "direct" ? null : (
        <div className="person-acts">
          <span className="person-note ok"><CheckIcon size={14} aria-hidden /> {m.check?.state === "fine" ? "Checked and sent" : `You ${m.sentText ? "changed it and " : ""}sent it`} to {ai}</span>
          {m.state === "counting" && <button type="button" className="btn ghost" disabled={busy} onClick={() => void undo(m.id)}>Undo</button>}
        </div>
      )}
    </PersonTurn>
  );
}

export const JoinedPill = ({ name, let: letIn, at }: { name: string; let: boolean; at: string }) =>
  <div className="chat-note" title={fullTime(at)}>{letIn ? `You let ${name} in` : `${name} joined`}</div>;
