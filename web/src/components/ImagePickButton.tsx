import { useEffect, useRef, useState, type RefObject } from "react";
import { ACCEPT, FILE_KINDS, PHOTO_ACCEPT } from "../lib/attachText";
import { HeaderMenu, type MenuItem } from "../app/HeaderMenu";
import { useCamera } from "./useCamera";
import { CameraIcon, CropIcon, ImageIcon, PaperclipIcon, PlusIcon } from "./icons";
import { api } from "../lib/api";
import type { useImagePaste } from "../lib/imagePaste";
import { MoreSheet } from "../app/PhoneNav";
import { usePhone } from "../hooks/usePhone";

/**
 * "Attach" button next to a markdown box: opens the system picker and adds the chosen images and files like a paste.
 * The way in where paste and drop don't work. Phones separate the camera from Photo (images only, so the phone opens
 * its gallery straight away) and a paperclip for files; a mixed picker there only offers Camera / Files. With `merged`
 * both chats get a single "+" menu for attachments and any extra tools.
 */
export function ImagePickButton({ images, target, disabled, className = "", merged, extra, split }: {
  images: ReturnType<typeof useImagePaste>;
  target: RefObject<HTMLTextAreaElement>;
  disabled?: boolean;
  className?: string;
  merged?: boolean;
  /** Separate, labelled photo and file buttons on both screen sizes. */
  split?: boolean;
  /** With `merged`: more rows in the "+" menu, after Photo and File (the chat's Snippet, Skill, old chat). */
  extra?: MenuItem[];
}) {
  const phone = usePhone();
  const canShoot = useScreenshotAvailable(!phone);
  const [sheet, setSheet] = useState(false);
  const photo = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const camera = useCamera(files => {
    if (!disabled && target.current) images.pick(target.current, files);
  });
  // No `capture` on Photo or File: the phone then offers its library rather than only the camera.
  const input = (ref: RefObject<HTMLInputElement>, accept: string) => (
    <input ref={ref} type="file" accept={accept} multiple hidden tabIndex={-1}
      onChange={(e) => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = ""; // picking the same file again still fires change
        if (files.length && target.current) images.pick(target.current, files);
      }} />
  );
  if (phone && merged) {
    const label = extra?.length ? "Add a photo, file, mention, snippet or skill" : "Add a photo or file";
    return (
      <span className="image-pick-group">
        <button type="button" className={`btn small image-pick add-pick ${className}`} disabled={disabled}
          aria-label={label} aria-haspopup="menu" title={label} onClick={() => setSheet(true)}>
          <PlusIcon size={20} />
        </button>
        {sheet && (
          <MoreSheet label="Add" onClose={() => setSheet(false)} items={[
            { label: "Photo", icon: <ImageIcon />, title: "Add photos from your gallery", onSelect: () => photo.current?.click() },
            ...(camera ? [{ label: "Camera", icon: <CameraIcon />, title: "Take a photo", onSelect: camera }] : []),
            { label: "File", icon: <PaperclipIcon />, title: `Add a file: ${FILE_KINDS}`, onSelect: () => file.current?.click() },
            ...(extra ?? []),
          ]} />
        )}
        {input(photo, PHOTO_ACCEPT)}
        {input(file, ACCEPT)}
      </span>
    );
  }
  if (merged) {
    return (
      <div className="image-pick-group">
        <HeaderMenu theme={false} label={extra?.length ? "Add files or tools" : "Add files"} disabled={disabled}
          icon={<PlusIcon size={20} />} items={[
            { label: "Attach images or files", icon: <PaperclipIcon />, title: FILE_KINDS, onSelect: () => file.current?.click() },
            ...(canShoot ? [{ label: SHOT, icon: <CropIcon />, onSelect: () => target.current && images.shoot(target.current) }] : []),
            ...(extra?.filter((item) => !item.off) ?? []),
          ]} />
        {input(file, ACCEPT)}
      </div>
    );
  }
  const screenshot = canShoot && (
    <button type="button" className={`btn small image-pick shot-pick ${className}`} disabled={disabled}
      aria-label={SHOT} title={SHOT} onClick={() => target.current && images.shoot(target.current)}>
      <CropIcon />
    </button>
  );
  if (phone || split) {
    return (
      <span className="image-pick-group">
        <button type="button" className={`btn small image-pick ${className}`} disabled={disabled}
          title="Add photos from your gallery" onClick={() => photo.current?.click()}>
          <ImageIcon /> <span className="image-pick-label">Photo</span>
        </button>
        {camera && (
          <button type="button" className={`btn small image-pick camera-pick ${className}`} disabled={disabled}
            aria-label="Camera" title="Take a photo" onClick={camera}>
            <CameraIcon /> <span className="image-pick-label">Camera</span>
          </button>
        )}
        <button type="button" className={`btn small image-pick file-pick ${className}`} disabled={disabled}
          aria-label="Add file" title={`Add a file: ${FILE_KINDS}`} onClick={() => file.current?.click()}>
          <PaperclipIcon />{split && <span className="image-pick-label">File</span>}
        </button>
        {input(photo, PHOTO_ACCEPT)}
        {input(file, ACCEPT)}
        {screenshot}
      </span>
    );
  }
  return (
    <>
      <button type="button" className={`btn small image-pick ${className}`} disabled={disabled}
        title={`Attach images or files: ${FILE_KINDS} (or paste / drop them into the text)`}
        onClick={() => file.current?.click()}>
        <PaperclipIcon /> <span className="image-pick-label">Attach</span>
      </button>
      {input(file, ACCEPT)}
      {screenshot}
    </>
  );
}

const SHOT = "Screenshot part of the screen";

function useScreenshotAvailable(enabled: boolean) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    api.screenshotAvailable().then((a) => live && setAvailable(a));
    return () => { live = false; };
  }, [enabled]);
  return enabled && available;
}
