/** What can be attached and how attachments look in markdown (kept free of React/DOM so they can be unit tested). */

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** Same lists as rust/board/crates/base/src/tickets/photos.rs (a test keeps them in sync). */
export const DOC_EXTS = ["pdf", "docx", "xlsx", "pptx"];
export const AUDIO_EXTS = ["mp3", "m4a", "wav", "ogg", "opus"];
export const VIDEO_EXTS = ["mp4"];
export const TEXT_EXTS = [
  "txt", "md", "csv", "tsv", "json", "js", "jsx", "ts", "tsx", "py", "rb", "go", "java", "c", "h", "cpp", "cs", "php",
  "swift", "kt", "rs", "html", "css", "yaml", "yml", "xml", "toml", "ini", "log", "sql", "sh",
];
export const FILE_EXTS = [...DOC_EXTS, ...AUDIO_EXTS, ...VIDEO_EXTS, ...TEXT_EXTS];
/** The kinds besides images, for the picker's hints. */
export const FILE_KINDS = "PDF, Word, Excel, PowerPoint, audio, mp4 video, text or code";
const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp"];
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** The file picker's `accept`: images plus the file extensions. `audio/*` too: phones know recordings by type and may
 *  grey out an ending they don't know (.opus); `refusal` turns down the other sound files. */
export const ACCEPT = ["image/png", "image/jpeg", "image/gif", "image/webp", "audio/*", "video/mp4", ...FILE_EXTS.map((e) => `.${e}`)].join(",");

/** The phone's Photo button: images only, so phones open the photo gallery straight away instead of a Camera / Files sheet. */
export const PHOTO_ACCEPT = "image/*";

export const extOf = (name: string) => (name.includes(".") ? name.split(".").pop()!.toLowerCase() : "");

export const isImageFile = (f: { name: string; type: string }) => IMAGE_TYPES.includes(f.type);

/** Why a file can't be attached, or null when it can. */
export function refusal(f: { name: string; type: string; size: number }): string | null {
  if (!isImageFile(f) && !FILE_EXTS.includes(extOf(f.name))) {
    return `${f.name || "file"}: this kind of file can't be added (images, PDF, Word, Excel, PowerPoint, audio, mp4 videos, text and code files can)`;
  }
  if (f.size > MAX_ATTACHMENT_BYTES) return `${f.name || "file"}: too large (max 25 MB)`;
  if (f.size === 0) return `${f.name || "file"}: the file is empty`;
  return null;
}

/**
 * The original name shown in the markdown link (`[name](/api/attachments/…)`). Cleaned so it can't break the
 * link: square brackets become round ones; no line breaks, control characters, `<>` backticks or backslashes.
 * Same rules as cleanFileName in src/board/attachments.ts.
 */
export function cleanFileName(name: string): string {
  const out = name.replace(/\[/g, "(").replace(/]/g, ")").replace(/[<>`\\]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
  return out || "file";
}

export const isAudio = (name: string) => AUDIO_EXTS.includes(extOf(name));

export const isVideo = (name: string) => VIDEO_EXTS.includes(extOf(name));

export type FileKind = { tile: string; type: string; cls: string };

/** The card's tile text, the type word under the name, and its colour class. */
export function fileKind(name: string): FileKind {
  const ext = extOf(name);
  if (ext === "pdf") return { tile: "PDF", type: "PDF", cls: "pdf" };
  if (ext === "docx") return { tile: "DOC", type: "Word", cls: "doc" };
  if (ext === "xlsx") return { tile: "XLS", type: "Excel", cls: "xls" };
  if (ext === "pptx") return { tile: "PPT", type: "PowerPoint", cls: "ppt" };
  if (IMAGE_EXTS.includes(ext)) return { tile: "IMG", type: "Image", cls: "img" };
  if (isAudio(name)) return { tile: ext.toUpperCase(), type: "Audio", cls: "audio" };
  if (isVideo(name)) return { tile: ext.toUpperCase(), type: "Video", cls: "video" };
  if (sentAs(name) === "page") return { tile: "WEB", type: "Page", cls: "txt" };
  if (ext === "md" || ext === "txt" || ext === "log") return { tile: ext.toUpperCase(), type: "Text", cls: "txt" };
  return { tile: ext.toUpperCase().slice(0, 4) || "FILE", type: ext === "csv" || ext === "tsv" ? "Table" : "Code", cls: "txt" };
}

/** What a click on the file's card shows in a window over the chat (SentFile.tsx); null: the browser opens it. */
export function sentAs(name: string): "page" | "report" | null {
  const ext = extOf(name);
  return ext === "html" || ext === "htm" ? "page" : ext === "md" ? "report" : null;
}
/** A bigger report would hold up the page while it is drawn: it opens in a tab, as plain text. */
export const SENT_REPORT_MAX = 2 * 1024 * 1024;

/** Opens in a new tab (PDF, images, audio, videos, text) rather than downloading (Office files). */
export const opensInline = (name: string) => !["docx", "xlsx", "pptx"].includes(extOf(name));

/** Seconds as "0:47" or "1:02:05". */
export function formatTime(seconds: number): string {
  const s = Math.floor(seconds);
  const two = (n: number) => String(n).padStart(2, "0");
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}:${two(s % 60)}` : `${Math.floor(m / 60)}:${two(m % 60)}:${two(s % 60)}`;
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

/** Link to a stored attachment carrying the name it should open or download under. */
export function fileHref(stored: string, name: string, download = false): string {
  return `/api/attachments/${stored}?${download ? "download=1&" : ""}name=${encodeURIComponent(name)}`;
}

/** The name an attachment is stored under. */
export const NAME = "[0-9a-f]{32}\\.[a-z0-9]+";
const STORED = new RegExp(`^${NAME}$`);
/** Whether this is a stored attachment's name and nothing more, no path ("../") that leads elsewhere on the board. */
export const isStoredName = (name: string | undefined): name is string => !!name && STORED.test(name);
/** A stored attachment in a link or image source: the UI URL, or the absolute path Claude was given. */
export const ATTACHMENT_SRC = new RegExp(`(?:^|/)attachments/(${NAME})(?:[?#].*)?$`);

/** Placeholder for a file while it uploads; `n` keeps two uploads of the same name apart. */
export const fileHolder = (name: string, n: number) => `[Uploading ${cleanFileName(name)}…](#upload-${n})`;

export type DraftFile =
  | { state: "done"; name: string; stored: string; token: string }
  | { state: "uploading"; name: string; token: string };

// No "[" in the name (cleanFileName takes it out): one typed before a file stays the user's.
const DONE_RE = new RegExp(`\\[([^[\\]\\n]*)\\]\\(/api/attachments/(${NAME})\\)`, "g");
const UPLOADING_RE = /\[Uploading ([^\]\n]*)…\]\(#upload-\d+\)/g;

/** The non-image files in a draft, in order: uploaded links and ones still uploading. `token` is their markdown. */
export function draftFiles(text: string): DraftFile[] {
  return filesAt(text).map((x) => x.f);
}

export function filesAt(text: string): { at: number; f: DraftFile }[] {
  const out: { at: number; f: DraftFile }[] = [];
  for (const m of text.matchAll(DONE_RE)) {
    if (m.index! > 0 && text[m.index! - 1] === "!") continue; // an image
    out.push({ at: m.index!, f: { state: "done", name: m[1] || m[2], stored: m[2], token: m[0] } });
  }
  for (const m of text.matchAll(UPLOADING_RE)) out.push({ at: m.index!, f: { state: "uploading", name: m[1], token: m[0] } });
  return out.sort((a, b) => a.at - b.at);
}

export type DraftPhoto =
  | { state: "done"; src: string; token: string }
  | { state: "uploading"; token: string };

const PHOTO_DONE_RE = new RegExp(`!\\[[^\\]\\n]*\\]\\((/api/attachments/${NAME})\\)`, "g");
/** useImagePaste's placeholder for a photo while it uploads (`![uploading image 3…]()`). */
const PHOTO_UPLOADING_RE = /!\[uploading image \d+…\]\(\)/g;

export function photosAt(text: string): { at: number; p: DraftPhoto }[] {
  const out: { at: number; p: DraftPhoto }[] = [];
  for (const m of text.matchAll(PHOTO_DONE_RE)) out.push({ at: m.index!, p: { state: "done", src: m[1], token: m[0] } });
  for (const m of text.matchAll(PHOTO_UPLOADING_RE)) out.push({ at: m.index!, p: { state: "uploading", token: m[0] } });
  return out.sort((a, b) => a.at - b.at);
}

/** The photos in a draft, in text order: uploaded ones (`![…](/api/attachments/…)`) and ones still uploading. `token` is their markdown. */
export function draftPhotos(text: string): DraftPhoto[] {
  return photosAt(text).map((x) => x.p);
}

/** A stored picture in a message's words: the page's link, or the file's place on the board's computer (as the AI reads it). */
const SENT_PHOTO_RE = /!\[[^\]\n]*\]\((?:[^()\n]*\/)?attachments\/([0-9a-f]{32}\.(?:png|jpe?g|gif|webp))\)/g;

export const photoMarkdown = (src: string) => `![image](${src})`;

/** A text cut into its words and the pictures in it. A line that held only pictures goes with them; without pictures the text stays as it is. */
export function splitPhotos(text: string): { text: string; photos: string[] } {
  const photos: string[] = [];
  const lines = text.split("\n").flatMap((l) => {
    const before = photos.length;
    const rest = l.replace(SENT_PHOTO_RE, (_, name: string) => { photos.push(`/api/attachments/${name}`); return ""; });
    return photos.length === before ? [l] : rest.trim() ? [rest.trimEnd()] : [];
  });
  return photos.length ? { text: lines.join("\n").trim(), photos } : { text, photos };
}

/** The text where only words can stand (a card's line, an alert): each picture is named instead of its link. */
export const photosInWords = (text: string) => text.replace(SENT_PHOTO_RE, "(picture)");

export type DraftAttachment = { kind: "photo"; photo: DraftPhoto } | { kind: "file"; file: DraftFile };

/** Everything attached to a draft, photos and files, in the order their lines appear in the text. */
export function draftAttachments(text: string): DraftAttachment[] {
  const all = [
    ...photosAt(text).map(({ at, p }) => ({ at, a: { kind: "photo", photo: p } as DraftAttachment })),
    ...filesAt(text).map(({ at, f }) => ({ at, a: { kind: "file", file: f } as DraftAttachment })),
  ];
  return all.sort((x, y) => x.at - y.at).map((x) => x.a);
}

// Older drafts can also end a line with the final parenthesis deleted.
const BROKEN_UPLOAD = /(?:!\[uploading image \d+…\]\(|\[Uploading [^\]\n]*…\]\(#upload-\d+)$/gm;

export function uploadTokens(text: string) {
  return [...text.matchAll(PHOTO_UPLOADING_RE), ...text.matchAll(UPLOADING_RE), ...text.matchAll(BROKEN_UPLOAD)].map(m => m[0]);
}
