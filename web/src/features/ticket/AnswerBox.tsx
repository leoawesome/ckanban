import { useLayoutEffect, useRef, useState } from "react";
import { AttachmentChips } from "../../components/AttachmentChips";
import { FormError } from "../../components/formParts";
import { useCamera } from "../../components/useCamera";
import { CameraIcon, ImageIcon } from "../../components/icons";
import { PHOTO_ACCEPT, photoMarkdown } from "../../lib/attachText";
import { autoGrow } from "../../lib/autoGrow";
import { enterSends } from "../../lib/enterSends";
import { OWN_DRAG } from "../../lib/imagePaste";

/** The pictures of one box: those that are in, the markers of those uploading, and what went wrong with others. */
export interface BoxPictures {
  photos: string[];
  uploads: string[];
  error: string | null;
  add: (files: File[]) => void;
  /** Takes a picture out. */
  remove: (src: string) => void;
  /** Stops an upload, by its marker. */
  cancel: (token: string) => void;
}

/**
 * A free-text answer box of the question form: grows to about 6 lines, then scrolls. Enter runs `onEnter`, Shift+Enter
 * adds a new line, and nothing fires while an IME is composing. The buttons add pictures (so do a paste
 * and a drop on the box); they stand as tiles under the words.
 */
export function AnswerBox({ value, onChange, onEnter, autoFocus, disabled, placeholder, label, className = "", inputRef, pictures }: {
  value: string;
  /** Its name for screen readers (the placeholder is only an example and goes away while typing). */
  label: string;
  onChange: (v: string) => void;
  onEnter: () => void;
  autoFocus?: boolean;
  disabled?: boolean;
  placeholder: string;
  className?: string;
  inputRef?: React.MutableRefObject<HTMLTextAreaElement | null>;
  pictures: BoxPictures;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [over, setOver] = useState(false);
  const { photos, uploads, error } = pictures;
  const add = (list: FileList | File[] | null | undefined) => {
    const files = Array.from(list ?? []);
    if (files.length && !disabled) pictures.add(files);
    return files.length > 0;
  };
  const camera = useCamera(add);
  const stacked = !!camera;
  useLayoutEffect(() => autoGrow(ref.current, 6), [value, stacked]);
  const gallery = (
    <button ref={button} type="button" className="qbox-add" disabled={disabled} aria-label="Add a picture" title="Add a picture" onClick={() => picker.current?.click()}>
      <ImageIcon size={20} />
    </button>
  );
  const remove = (token: string) => {
    const src = photos.find((p) => photoMarkdown(p) === token);
    if (src) pictures.remove(src);
    else pictures.cancel(token);
    // Its ✕ is gone: without this the keyboard would be on the page, where an arrow changes ticket.
    button.current?.focus({ preventScroll: true });
  };
  const carriesFiles = (e: React.DragEvent) => e.dataTransfer.types.includes("Files") && !e.dataTransfer.types.includes(OWN_DRAG);
  return (
    <div className={`qbox ${className}${over ? " drop-target" : ""}`}
      onDragStart={(e) => e.dataTransfer.setData(OWN_DRAG, "1")}
      onDragOver={(e) => { if (carriesFiles(e)) { e.preventDefault(); setOver(!disabled); } }}
      onDragLeave={(e) => setOver(over && e.currentTarget.contains(e.relatedTarget as Node | null))}
      onDrop={(e) => {
        setOver(false);
        if (!carriesFiles(e)) return;
        e.preventDefault();
        add(e.dataTransfer.files);
      }}>
      <div className={stacked ? "qbox-line stacked" : "qbox-line"}>
        <textarea ref={(el) => { ref.current = el; if (inputRef) inputRef.current = el; }} rows={1} autoFocus={autoFocus} disabled={disabled}
          className={`qother ${className}`} value={value} placeholder={placeholder} aria-label={label}
          onChange={(e) => onChange(e.target.value)}
          onPaste={(e) => { if (add(e.clipboardData?.files)) e.preventDefault(); }}
          onKeyDown={(e) => {
            if (enterSends(e)) {
              e.preventDefault();
              if (!e.repeat) onEnter();
            }
          }} />
        {camera ? (
          <div className="qbox-tools" onClick={(e) => {
            if (e.target === e.currentTarget && !disabled) ref.current?.focus();
          }}>
            <button type="button" className="qbox-add" disabled={disabled} aria-label="Take a photo" title="Take a photo" onClick={camera}>
              <CameraIcon size={20} />
            </button>
            {gallery}
          </div>
        ) : gallery}
        {/* No `capture` on the gallery input: the phone then offers its library too. */}
        <input ref={picker} type="file" accept={PHOTO_ACCEPT} multiple hidden tabIndex={-1}
          onChange={(e) => {
            add(e.currentTarget.files);
            e.currentTarget.value = ""; // picking the same picture again still fires change
          }} />
      </div>
      <AttachmentChips text={[...photos.map(photoMarkdown), ...uploads].join("\n")} images={{ remove }} locked={disabled} />
      <FormError>{error}</FormError>
    </div>
  );
}
