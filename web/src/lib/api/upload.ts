import { isImageFile } from "../attachText";
import { boardDown } from "../boardDown";
import { shareSid, therePath, uploadPath } from "../shareMode";
import { subscribe, underway } from "./request";
import { AT_ONCE_SHARED, steadyUpload, type Answer, type Arrived, type Uploaded } from "../steadyUpload";

/** XMLHttpRequest, not fetch: fetch doesn't say that a body is moving. */
function send(file: File, id: string, signal: AbortSignal, moved: () => void): Promise<Answer> {
  return new Promise((yes, no) => {
    const x = new XMLHttpRequest();
    x.open("POST", uploadPath());
    // Images go up with their type; other files as bytes with their name (the server checks both).
    if (isImageFile(file)) x.setRequestHeader("content-type", file.type);
    else {
      x.setRequestHeader("content-type", "application/octet-stream");
      x.setRequestHeader("x-file-name", encodeURIComponent(file.name));
    }
    x.setRequestHeader("x-upload-id", id);
    x.upload.onprogress = moved;
    x.onload = () => {
      let body: unknown = null;
      try { body = JSON.parse(x.responseText); } catch { /* not the board's answer */ }
      if (body) boardDown.answered();
      yes({ status: x.status, statusText: x.statusText, body });
    };
    x.onerror = () => no(new TypeError("no answer"));
    x.onabort = () => no(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", () => x.abort(), { once: true });
    x.send(file);
  });
}

async function arrived(id: string, signal: AbortSignal): Promise<Arrived> {
  if (shareSid()) return "unknown"; // not on the shared address's list
  const r = await fetch(`/api/attachments/${id}/arrived`, { cache: "no-store", signal });
  const said = await r.json() as { bytes?: number | null };
  // A board from before 24 Dec 2026 doesn't know this question.
  if (r.status === 404) return "unknown";
  if (!r.ok) throw new Error(`${r.status}`);
  return said.bytes ?? null;
}

/** The board's own word on a try, over the live connection. */
const told = (id: string, fn: (bytes: number) => void) => subscribe((e) => { if (e.type === "upload.arrived" && e.id === id) fn(e.bytes); });

/** Whether the board itself answers, not a page of something in between. */
async function boardThere(signal: AbortSignal) {
  const r = await fetch(therePath(), { cache: "no-store", signal });
  if (!r.ok) return false;
  await r.json();
  return true;
}

/** Uploads a photo or file, over a bad line too (see lib/steadyUpload.ts). `wanted`: whether it still has its place in the text. */
export function uploadAttachment(file: File, signal?: AbortSignal, wanted?: () => Promise<boolean>): Promise<Uploaded> {
  return underway(steadyUpload({ send: (id, s, moved) => send(file, id, s, moved), arrived, told, boardThere, size: file.size, atOnce: shareSid() ? AT_ONCE_SHARED : undefined, board: boardDown },
    signal ?? new AbortController().signal, wanted));
}
