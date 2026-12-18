import { useEffect, useRef, useState, type RefObject } from "react";
import { ACCEPT, PHOTO_ACCEPT } from "../lib/attachText";
import type { MenuItem } from "../app/HeaderMenu";
import { CropIcon, ImageIcon, PaperclipIcon, PlusIcon } from "./icons";
import { api } from "../lib/api";
import type { useImagePaste } from "../lib/imagePaste";
import { MoreSheet } from "../app/PhoneNav";
import { usePhone } from "../hooks/usePhone";

const FILE_TYPES = "PDF, Word, Excel, PowerPoint, text or code";

/**
 * "Attach" button next to a markdown box: opens the system picker and adds the chosen images and files like a paste.
 * The way in where paste and drop don't work. Phones get two buttons instead: Photo (images only, so the phone opens
 * its gallery straight away) and a paperclip for files; a mixed picker there only offers Camera / Files. With `merged`
 * a phone gets a paperclip for Photo and File in Quick Chat, or a "+" when the sheet also offers other actions.
 */
export function ImagePickButton({ images, target, disabled, className = "", merged, extra, split }: {
  images: ReturnType<typeof useImagePaste>;
  target: RefObject<HTMLTextAreaElement>;
  disabled?: boolean;
  className?: string;
  merged?: boolean;
  /** Separate, labelled photo and file buttons on both screen sizes. */
  split?: boolean;
  /** With `merged` on a phone: more rows in the "+" sheet, after Photo and File (the chat's Snippet, Skill, old chat). */
  extra?: MenuItem[];
}) {
  const phone = usePhone();
  const [sheet, setSheet] = useState(false);
  const photo = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  // No `capture`: the phone then offers its library rather than only the camera.
  const input = (ref: RefObject<HTMLInputElement>, accept: string) => (
    <input ref={ref} type="file" accept={accept} multiple hidden tabIndex={-1}
      onChange={(e) => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = ""; // picking the same file again still fires change
        if (files.length && target.current) images.pick(target.current, files);
      }} />
  );
  if (phone && merged) {
    const label = extra?.length ? "Add a photo, file, snippet or skill" : "Add a photo or file";
    return (
      <span className="image-pick-group">
        <button type="button" className={`btn small image-pick add-pick ${className}`} disabled={disabled}
          aria-label={label} aria-haspopup="menu" title={label} onClick={() => setSheet(true)}>
          {extra?.length ? <PlusIcon size={16} /> : <PaperclipIcon size={20} />}
        </button>
        {sheet && (
          <MoreSheet label="Add" onClose={() => setSheet(false)} items={[
            { label: "Photo", icon: <ImageIcon />, title: "Add photos from your gallery", onSelect: () => photo.current?.click() },
            { label: "File", icon: <PaperclipIcon />, title: `Add a file: ${FILE_TYPES}`, onSelect: () => file.current?.click() },
            ...(extra ?? []),
          ]} />
        )}
        {input(photo, PHOTO_ACCEPT)}
        {input(file, ACCEPT)}
      </span>
    );
  }
  if (phone || split) {
    return (
      <span className="image-pick-group">
        <button type="button" className={`btn small image-pick ${className}`} disabled={disabled}
          title="Add photos from your gallery" onClick={() => photo.current?.click()}>
          <ImageIcon /> <span className="image-pick-label">Photo</span>
        </button>
        <button type="button" className={`btn small image-pick file-pick ${className}`} disabled={disabled}
          aria-label="Add file" title={`Add a file: ${FILE_TYPES}`} onClick={() => file.current?.click()}>
          <PaperclipIcon />{split && <span className="image-pick-label">File</span>}
        </button>
        {input(photo, PHOTO_ACCEPT)}
        {input(file, ACCEPT)}
        {!phone && <ScreenshotButton images={images} target={target} disabled={disabled} className={className} />}
      </span>
    );
  }
  return (
    <>
      <button type="button" className={`btn small image-pick ${className}`} disabled={disabled}
        title={`Attach images or files: ${FILE_TYPES} (or paste / drop them into the text)`}
        onClick={() => file.current?.click()}>
        <PaperclipIcon /> <span className="image-pick-label">Attach</span>
      </button>
      {input(file, ACCEPT)}
      <ScreenshotButton images={images} target={target} disabled={disabled} className={className} />
    </>
  );
}

const SHOT = "Screenshot part of the screen";

/**
 * Next to Attach on a desktop: the Mac's crosshair, and the dragged region lands in the box like a pasted image.
 * Shown only where the server can take one (the board opened on the Mac it runs on); phones never get it.
 */
function ScreenshotButton({ images, target, disabled, className }: {
  images: ReturnType<typeof useImagePaste>;
  target: RefObject<HTMLTextAreaElement>;
  disabled?: boolean;
  className: string;
}) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let live = true;
    api.screenshotAvailable().then((a) => live && setAvailable(a));
    return () => { live = false; };
  }, []);
  if (!available) return null;
  return (
    <button type="button" className={`btn small image-pick shot-pick ${className}`} disabled={disabled}
      aria-label={SHOT} title={SHOT} onClick={() => target.current && images.shoot(target.current)}>
      <CropIcon />
    </button>
  );
}
