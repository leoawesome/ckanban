// What the menu of a link offers (LinkMenu.tsx draws it), and what one click on it does.
import type { ReactNode } from "react";
import { toast } from "../../components/toast";
import { DownloadIcon, ExternalIcon, FileIcon, FolderOpenIcon, GlobeIcon, WindowIcon, CopyIcon } from "../../components/icons";
import { copy, type MacPath } from "../../lib/api";
import type { FileLinks } from "../../lib/fileLinkContext";
import { fileApp, hostKind, machine } from "../../lib/host";
import { macOnly, onThisMac } from "../../lib/links";
import { isMac } from "../../lib/platform";
import { openPage, opensBeside } from "../webview/openInApp";

/** A link with a menu: a path the board found, or a web address. */
export type LinkTarget = { web: string } | { path: string; about: MacPath; links: FileLinks };

export interface LinkRow {
  label: string;
  icon: ReactNode;
  run: () => void;
  /** The click on the link that does the same, on a computer. */
  keys?: string;
  /** It opens a window or a download, which a phone only allows inside the tap itself. */
  inTap?: true;
}

const CLICK = "Click";
const FAR_CLICK = isMac ? "⇧⌘ Click" : "Ctrl Shift Click";

export function download(url: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = "";
  document.body.append(a);
  a.click();
  a.remove();
}

export async function copyWords(text: string) {
  const ok = await copy(text);
  toast(ok ? "Copied" : "Couldn't copy", ok ? {} : { tone: "error" });
}

const reveal = (go: () => void, keys?: string): LinkRow => ({ label: hostKind() === "mac" ? `Reveal in ${fileApp()}` : "Show in folder", icon: <FolderOpenIcon size={16} />, run: go, keys });

/** What can be done with a file apart from opening it here: in a link's menu, and behind ⋯ on the open file. */
export function fileRows({ about, onMac, url }: { about: Pick<MacPath, "kind" | "runs">; onMac: (action: "open" | "reveal") => void; url: string }, keys = false): LinkRow[] {
  const out: LinkRow[] = [];
  if (onThisMac()) {
    if (!about.runs) out.push({ label: "Open with default app", icon: <WindowIcon size={16} />, run: () => onMac("open"), keys: keys ? FAR_CLICK : undefined });
    out.push(reveal(() => onMac("reveal"), keys && about.runs ? FAR_CLICK : undefined));
  } else out.push({ label: "Download", icon: <DownloadIcon size={16} />, run: () => download(url), inTap: true });
  return out;
}

export function linkRows(t: LinkTarget, phone: boolean): { text: string; rows: LinkRow[]; note?: string } {
  if ("web" in t) {
    const inBoard = { label: opensBeside() ? "Open beside the chat" : "Open in the board's browser", icon: <GlobeIcon size={16} />, run: () => openPage(t.web), keys: FAR_CLICK };
    if (!onThisMac() && macOnly(t.web)) {
      return { text: t.web, rows: [{ ...inBoard, keys: undefined }], note: `This address only works on your ${machine()}, so it opens in the board's browser there.` };
    }
    return { text: t.web, rows: [{ label: phone ? "Open in this phone's browser" : "Open in a new tab", icon: <ExternalIcon size={16} />, run: () => { window.open(t.web, "_blank", "noopener,noreferrer"); }, keys: CLICK, inTap: true }, inBoard] };
  }
  const { path, about, links } = t;
  const onMac = (action: "open" | "reveal") => links.onMac!(path, action);
  if (about.kind === "folder") {
    if (onThisMac()) return { text: about.path, rows: [reveal(() => onMac("reveal"), CLICK)] };
    return { text: about.path, note: `This is ${about.runs ? "an app" : "a folder"} on your ${machine()}.`, rows: [{ label: "Copy path", icon: <CopyIcon size={16} />, run: () => void copyWords(about.path), inTap: true }] };
  }
  return { text: about.path, rows: [
    { label: !phone && links.beside?.() ? "Open beside the chat" : "Open file", icon: <FileIcon size={16} />, run: () => links.open(path), keys: CLICK },
    ...fileRows({ about, onMac, url: links.downloadUrl!(path) }, true),
  ] };
}

/** One click on the link. `far`: ⇧⌘. "menu": the link can't go anywhere from here, so its menu says why; false: the browser's own way. */
export function clickLink(t: LinkTarget, far: boolean): "done" | "menu" | false {
  const mac = onThisMac();
  if ("web" in t) {
    if (!far) return !mac && macOnly(t.web) ? "menu" : false;
    openPage(t.web);
    return "done";
  }
  const { path, about, links } = t;
  if (about.kind === "folder") {
    if (!mac) return "menu";
    links.onMac!(path, "reveal");
  } else if (far && mac) links.onMac!(path, about.runs ? "reveal" : "open");
  else links.open(path);
  return "done";
}
