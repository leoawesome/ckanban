import { useImageField } from "../../lib/imageLabels";
import { useMemo, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { AttachmentChips } from "../../components/AttachmentChips";
import { ImagePickButton } from "../../components/ImagePickButton";
import type { useImagePaste } from "../../lib/imagePaste";
import { useSlashCommands, useSlashPicker } from "../../components/SlashPicker";
import { useSnippetPicker } from "../board/SnippetPicker";
import type { SlashCommand } from "../chat/slashText";
import { useTypeTrigger } from "../../lib/typeTrigger";
import { usePhone } from "../../hooks/usePhone";

/** What `/` offers in a description: skills and custom commands (built-ins mean nothing outside the chat). */
export function useDescriptionCommands(slug: string, ticketId?: string): SlashCommand[] | null {
  const all = useSlashCommands(slug, ticketId);
  return useMemo(() => all?.filter((c) => c.kind !== "builtin") ?? null, [all]);
}

/**
 * The markdown description box of new tickets, the ticket panel and schedules: `@` inserts a snippet,
 * `/` picks a skill (just text: Claude reads it like the rest), images paste, drop or pick in. One look everywhere.
 */
export function DescriptionEditor({ slug, ticketId, value, setValue: save, images, inputRef, rows = 8, placeholder, ariaLabel, autoFocus, fill, onKeyDown, note, readOnly }: {
  slug: string;
  /** The ticket's own skills (its worktree); without one, the board folder's. */
  ticketId?: string;
  readOnly?: boolean;
  value: string;
  setValue: (v: string) => void;
  images?: ReturnType<typeof useImagePaste>;
  inputRef: RefObject<HTMLTextAreaElement>;
  rows?: number;
  placeholder?: string;
  ariaLabel?: string;
  autoFocus?: boolean;
  /** Grow to fill the parent (ticket panel) instead of a fixed number of rows. */
  fill?: boolean;
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  /** New ticket keeps uploads out of the title and only shows file controls and settings. */
  note?: { attachments: string; settings: ReactNode };
}) {
  const field = useImageField(value, inputRef, images);
  const setValue = (text: string) => save(field.read(text));
  const snippets = useSnippetPicker({ slug, ref: inputRef, setValue });
  const commands = useDescriptionCommands(slug, ticketId);
  const slash = useSlashPicker({ commands, ref: inputRef, setValue, inline: true });
  const phone = usePhone();
  // Phone buttons type `@` / `/` at the caret; after that render the caret moves past it and the picker opens.
  const typeTrigger = useTypeTrigger(inputRef, setValue, () => {
    snippets.handlers.onSelect();
    slash.handlers.onSelect();
  });
  // Keep the textarea focused (and the caret where it was) while a button is pressed.
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  const chips = images && <AttachmentChips text={note?.attachments ?? value} images={images} />;
  return (
    <>
    <div className={`desc-editor${fill ? " fill" : ""}${images?.dragOver ? " drop-target" : ""}`}>
      <textarea id={note ? "new-ticket-note" : undefined} ref={inputRef} rows={rows} value={field.text} readOnly={readOnly} onChange={(e) => { if (!readOnly) setValue(e.target.value); }} autoFocus={autoFocus} aria-label={ariaLabel}
        placeholder={placeholder ?? "Context, what done looks like, links…"} {...(readOnly ? {
          onDrop: (e: React.DragEvent) => e.preventDefault(),
          onPaste: (e: React.ClipboardEvent) => e.preventDefault(),
        } : images?.handlers)}
        {...(!readOnly && (slash.aria ?? snippets.aria ?? {}))}
        onSelect={() => { if (readOnly) return; snippets.handlers.onSelect(); slash.handlers.onSelect(); }}
        onBlur={() => { snippets.handlers.onBlur(); slash.handlers.onBlur(); }}
        onKeyDown={(e) => {
          if (readOnly) return;
          if (snippets.onKeyDown(e) || slash.onKeyDown(e)) return;
          onKeyDown?.(e);
        }} />
      {readOnly ? <div {...{ inert: "" }} style={{ display: "contents" }}>{chips}</div> : chips}
      {readOnly ? null : note ? (
        <div className="desc-editor-foot note-tools">
          {images && <ImagePickButton split images={images} target={inputRef} />}
          {note.settings}
        </div>
      ) : phone ? (
        // Phones: tap buttons instead of keyboard hints (paste and `@` / `/` are awkward on a phone keyboard).
        <div className="desc-editor-foot phone">
          {images && <ImagePickButton images={images} target={inputRef} className="desc-editor-tool" />}
          <button type="button" className="desc-editor-tool" onMouseDown={keepFocus} onClick={() => typeTrigger("@")}><kbd>@</kbd> Snippet</button>
          {!!commands?.length && (
            <button type="button" className="desc-editor-tool" onMouseDown={keepFocus} onClick={() => typeTrigger("/")}><kbd>/</kbd> Skill</button>
          )}
          {images?.uploading && <span className="desc-editor-status">Uploading…</span>}
        </div>
      ) : (
        <div className="desc-editor-foot">
          <span><kbd>@</kbd> snippet</span>
          <span><kbd>/</kbd> skill</span>
          {images && <span className="desc-editor-hint">{images.uploading ? "Uploading…" : "Paste or drop files"}</span>}
          {images && <ImagePickButton images={images} target={inputRef} className="desc-editor-pick" />}
        </div>
      )}
      {!readOnly && snippets.popup}
      {!readOnly && slash.popup}
    </div>
    {images?.error && <span className="form-error">{images.error}</span>}
    </>
  );
}
