import { useImageField } from "../../lib/imageLabels";
import { useEffect, useId, useRef, type ComponentProps, type ReactNode, type TextareaHTMLAttributes } from "react";
import { AttachmentChips } from "../../components/AttachmentChips";
import { ImagePickButton } from "../../components/ImagePickButton";
import { CloseIcon } from "../../components/icons";
import { KeyHint } from "../../components/KeyHint";
import { dismissToast, toast } from "../../components/toast";
import { isTouch } from "../../lib/enterSends";
import { useSpeechControls, type SpeechDraft } from "./SpeechControls";
import { SendOrStop } from "./ConvTurn";

type Props = Pick<ComponentProps<typeof ImagePickButton>, "images" | "target" | "extra"> &
  Pick<ComponentProps<typeof SendOrStop>, "running" | "stopping" | "onStop" | "onSend" | "sendOff"> & {
    /** A fresh outside share disables Send without announcing a send in progress. */
    settling?: boolean;
    speechDraft?: SpeechDraft;
    speechFace?: string;
    phone: boolean;
    draft: string;
    setDraft: (text: string) => void;
    field: TextareaHTMLAttributes<HTMLTextAreaElement>;
    hint: ReactNode;
    context: ReactNode;
    meta?: ReactNode;
    pickers?: ReactNode;
    warning?: ReactNode;
    /** The box asks a side question: a label in it says so, Send asks. `busy`: it is on its way. */
    aside?: { off: () => void; busy: boolean } | null;
  };

/** How long the removed line stays, as every message with an Undo. */
const UNDO_MS = 8000;

type Gone = { label: string; token: string; name?: string };

/** Typing or deleting took a photo or file out of the box: one line says so, with Undo. Files dropped while it stands join
 *  it, and those that come back by themselves (Cmd+Z, a paste) leave it: without any the line goes. */
function useRemovedLine(draft: string, images: Props["images"], target: Props["target"]) {
  const box = useId();
  const line = useRef<{ id: number; until: number; gone: Gone[] } | null>(null);
  // The box went away or shows another chat: its Undo would put the file in the wrong place.
  useEffect(() => () => {
    if (line.current) dismissToast(line.current.id);
    line.current = null;
  }, [images.key]);
  const latest = useRef(images);
  latest.current = images;
  const show = (gone: Gone[], ms: number) => {
    const text = gone.length > 1 ? `${gone.length} files removed`
      : gone[0].name === undefined ? `Photo ${gone[0].label.match(/\d+/)![0]} removed` : `Removed ${gone[0].name}`;
    const undo = () => {
      line.current = null;
      if (!target.current) return;
      latest.current.restore(target.current, gone.map((p) => p.token));
      if (!isTouch()) target.current.focus();
    };
    line.current = { gone, until: Date.now() + ms, id: toast(text, { ms, same: `removed ${box}`, action: { label: "Undo", run: undo } }) };
  };
  useEffect(() => {
    const now = line.current;
    const missing = now?.gone.filter((p) => !draft.includes(p.token)) ?? [];
    if (!now || missing.length === now.gone.length) return;
    const left = now.until - Date.now();
    if (missing.length && left > 0) return show(missing, left);
    dismissToast(now.id);
    line.current = null;
  }, [draft]);
  return (gone: Gone[]) => show([...(line.current && Date.now() < line.current.until ? line.current.gone : []), ...gone], UNDO_MS);
}

/** Each chat owns its draft, uploads, keyboard shortcuts and send rules. */
export function ChatComposer({ images, target, extra, running, stopping, onStop, onSend, sendOff,
  settling, speechDraft, speechFace, phone, draft, setDraft, field, hint, context, meta, pickers, warning, aside }: Props) {
  const editor = useImageField(draft, target, images, true, useRemovedLine(draft, images, target));
  const errorId = useId();
  const speech = useSpeechControls(images.key, speechDraft, target, field.disabled, speechFace);
  return (<>
    {speech.card}
    <div className={`composer chat-composer${aside ? " is-aside" : ""}`}>
      {speech.status}
      {speech.bar}
      <ImagePickButton images={images} target={target} disabled={field.disabled} merged extra={extra} />
      <textarea ref={target} rows={1} value={editor.text} className={images.dragOver ? "drop-target" : undefined}
        {...images.handlers} {...field} onChange={(e) => setDraft(editor.read(e.target.value))}
        onScroll={(e) => { e.currentTarget.toggleAttribute("data-scrolled", e.currentTarget.scrollTop > 4); }}
        aria-describedby={images.error ? errorId : undefined} />
      {aside && (
        <button type="button" className="aside-pill" disabled={aside.busy} aria-label="Side question. Turn off" title="Side question: the ticket doesn’t see it. Click to turn off."
          onMouseDown={(e) => e.preventDefault()} onClick={aside.off}>Aside<CloseIcon size={12} /></button>
      )}
      {!phone && hint}
      {pickers}
      <AttachmentChips key={images.key} text={draft} images={images} />
      {images.error && <div className="form-error" id={errorId} role="alert">{images.error} {images.interrupted && (
        <button type="button" className="btn" style={{ minHeight: "var(--tap)" }} onClick={() => { images.clearError(); target.current?.focus(); }}>Got it</button>
      )}</div>}
      {warning}
      <div className="composer-foot one-row">
        {context}
        <span className="composer-actions">
          <SendOrStop microphone={speech.button} running={running && !aside} hasDraft={!!draft.trim()} stopping={stopping} onStop={onStop} onSend={onSend}
            sendOff={sendOff || settling || images.interrupted} sending={sendOff && !stopping} uploading={images.uploading} label={aside ? (aside.busy ? "Asking…" : "Ask aside") : undefined} busy={aside?.busy} keyHint={phone ? null : <KeyHint keys="↵" />} />
        </span>
        {!phone && meta && <span className="composer-meta">{meta}</span>}
      </div>
    </div>
  </>);
}
