import { useImageField } from "../../lib/imageLabels";
import { useId, type ComponentProps, type ReactNode, type TextareaHTMLAttributes } from "react";
import { AttachmentChips } from "../../components/AttachmentChips";
import { ImagePickButton } from "../../components/ImagePickButton";
import { KeyHint } from "../../components/KeyHint";
import { SendOrStop } from "./ConvTurn";

type Props = Pick<ComponentProps<typeof ImagePickButton>, "images" | "target" | "extra"> &
  Pick<ComponentProps<typeof SendOrStop>, "running" | "stopping" | "onStop" | "onSend" | "sendOff"> & {
    phone: boolean;
    draft: string;
    setDraft: (text: string) => void;
    field: TextareaHTMLAttributes<HTMLTextAreaElement>;
    hint: ReactNode;
    context: ReactNode;
    meta?: ReactNode;
    pickers?: ReactNode;
    warning?: ReactNode;
    /** Left of Send while it works (Ask aside); the buttons then go under the text. */
    aside?: ReactNode;
  };

/** Each chat owns its draft, uploads, keyboard shortcuts and send rules. */
export function ChatComposer({ images, target, extra, running, stopping, onStop, onSend, sendOff,
  phone, draft, setDraft, field, hint, context, meta, pickers, warning, aside }: Props) {
  const editor = useImageField(draft, target, images, true);
  const errorId = useId();
  return (
    <div className={`composer chat-composer${aside ? " with-aside" : ""}`}>
      <ImagePickButton images={images} target={target} disabled={field.disabled} merged extra={extra} />
      <textarea ref={target} rows={1} value={editor.text} className={images.dragOver ? "drop-target" : undefined}
        {...images.handlers} {...field} onChange={(e) => setDraft(editor.read(e.target.value))}
        aria-describedby={images.error ? errorId : undefined} />
      {!phone && hint}
      {pickers}
      <AttachmentChips text={draft} images={images} />
      {images.error && <div className="form-error" id={errorId} role="alert">{images.error} {images.interrupted && (
        <button type="button" className="btn" style={{ minHeight: "var(--tap)" }} onClick={() => { images.clearError(); target.current?.focus(); }}>Got it</button>
      )}</div>}
      {warning}
      <div className="composer-foot one-row">
        {context}
        <span className="composer-actions">
          {aside}
          <SendOrStop running={running} hasDraft={!!draft.trim()} stopping={stopping} onStop={onStop} onSend={onSend}
            sendOff={sendOff || images.interrupted} uploading={images.uploading} keyHint={phone ? null : <KeyHint keys="↵" />} />
        </span>
        {!phone && meta && <span className="composer-meta">{meta}</span>}
      </div>
    </div>
  );
}
