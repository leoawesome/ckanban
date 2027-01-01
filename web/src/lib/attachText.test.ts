import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ACCEPT, ATTACHMENT_SRC, PHOTO_ACCEPT, cleanFileName, draftAttachments, draftFiles, draftPhotos, FILE_EXTS, fileHolder, fileHref, fileKind, formatSize, formatTime, MAX_ATTACHMENT_BYTES, photosInWords, refusal, splitPhotos,
} from "./attachText";

// The kinds of files as the server lists them, read from its source.
const SERVER = readFileSync(resolve(import.meta.dir, "../../../rust/board/crates/base/src/tickets/photos.rs"), "utf8");
const serverList = (name: string) => {
  const body = new RegExp(`pub const ${name}: [^=]*=\\s*\\[([\\s\\S]*?)\\];`).exec(SERVER)![1];
  return [...body.matchAll(/"([a-z0-9]+)"/g)].map((m) => m[1]);
};
const SERVER_EXTS = [...serverList("DOC_EXTS"), ...serverList("AUDIO_TYPES"), ...serverList("VIDEO_TYPES"), ...serverList("TEXT_EXTS")];
// The name cleaner the server has (clean_file_name in rust/board/crates/data/src/tickets/files.rs).
const SERVER_MAX = 25 * 1024 * 1024;
function serverClean(name: string): string {
  const out = name.replace(/\[/g, "(").replace(/]/g, ")").replace(/[<>`\\]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
  return out || "file";
}

const PDF = "0123456789abcdef0123456789abcdef.pdf";

test("the UI allows the same files as the server", () => {
  expect(FILE_EXTS).toEqual(SERVER_EXTS);
  for (const e of ["mp3", "m4a", "wav", "ogg", "opus"]) expect(SERVER_EXTS).toContain(e);
  expect(SERVER_EXTS).toContain("mp4");
  expect(MAX_ATTACHMENT_BYTES).toBe(SERVER_MAX);
  for (const n of ["a[b]\nc.pdf", "<x>`y`\\z.md", "  ", `${"a".repeat(200)}.pdf`, "Q3 (final).docx"]) expect(cleanFileName(n)).toBe(serverClean(n));
  expect(ACCEPT).toContain(".pdf");
  expect(ACCEPT).toContain("image/png");
  // Phones know recordings by type; the endings are there too.
  for (const a of ["audio/*", ".mp3", ".m4a", ".wav", ".ogg", ".opus"]) expect(ACCEPT.split(",")).toContain(a);
});

test("refusal explains files that can't be added", () => {
  expect(refusal({ name: "big-video.mov", type: "video/quicktime", size: 30e6 })).toContain("can't be added");
  expect(refusal({ name: "big.pdf", type: "application/pdf", size: 30 * 1024 * 1024 })).toBe("big.pdf: too large (max 25 MB)");
  expect(refusal({ name: "notes.md", type: "", size: 10 })).toBeNull();
  expect(refusal({ name: "image.png", type: "image/png", size: 10 })).toBeNull();
  expect(refusal({ name: "Voice 251226_091204.mp3", type: "audio/mpeg", size: 10 })).toBeNull();
  expect(refusal({ name: "film.mp4", type: "video/mp4", size: 10 })).toBeNull();
  expect(refusal({ name: "film.mp4", type: "video/mp4", size: 26 * 1024 * 1024 })).toBe("film.mp4: too large (max 25 MB)");
  expect(refusal({ name: "song.flac", type: "audio/flac", size: 10 })).toContain("audio");
  expect(refusal({ name: "setup.exe", type: "application/x-msdownload", size: 10 })).not.toBeNull();
});

test("draftFiles lists uploaded and uploading files but not images", () => {
  const holder = fileHolder("meeting notes.docx", 3);
  const text = `see\n![image](/api/attachments/${PDF.replace(".pdf", ".png")})\n[Q3 contract.pdf](/api/attachments/${PDF})\n${holder}`;
  expect(draftFiles(text)).toEqual([
    { state: "done", name: "Q3 contract.pdf", stored: PDF, token: `[Q3 contract.pdf](/api/attachments/${PDF})` },
    { state: "uploading", name: "meeting notes.docx", token: holder },
  ]);
});

test("file cards: kinds, sizes and links", () => {
  expect(fileKind("a.pdf")).toEqual({ tile: "PDF", type: "PDF", cls: "pdf" });
  expect(fileKind("a.docx").type).toBe("Word");
  expect(fileKind("a.xlsx").cls).toBe("xls");
  expect(fileKind("a.pptx").type).toBe("PowerPoint");
  expect(fileKind("a.py")).toEqual({ tile: "PY", type: "Code", cls: "txt" });
  // A page says what it is; its letters would say how it was made.
  for (const n of ["hours.html", "HOURS.HTM"]) expect(fileKind(n)).toEqual({ tile: "WEB", type: "Page", cls: "txt" });
  expect(fileKind("a.md")).toEqual({ tile: "MD", type: "Text", cls: "txt" });
  expect(fileKind("a.mp4")).toEqual({ tile: "MP4", type: "Video", cls: "video" });
  expect(formatSize(1.5 * 1024 ** 3)).toBe("1.5 GB");
  expect(fileKind("a.opus")).toEqual({ tile: "OPUS", type: "Audio", cls: "audio" });
  expect([0, 12.9, 305, 3725].map(formatTime)).toEqual(["0:00", "0:12", "5:05", "1:02:05"]);
  expect(formatSize(2.4 * 1024 * 1024)).toBe("2.4 MB");
  expect(formatSize(86 * 1024)).toBe("86 KB");
  expect(fileHref(PDF, "Q3 contract.pdf", true)).toBe(`/api/attachments/${PDF}?download=1&name=Q3%20contract.pdf`);
  expect(`/api/attachments/${PDF}`.match(ATTACHMENT_SRC)?.[1]).toBe(PDF);
  expect(`/Users/me/.claude-kanban/attachments/${PDF}`.match(ATTACHMENT_SRC)?.[1]).toBe(PDF);
  expect("/api/attachments/../x.pdf".match(ATTACHMENT_SRC)).toBeNull();
});

test("the phone's Photo button asks for images only, so phones open the gallery", () => {
  expect(PHOTO_ACCEPT).toBe("image/*");
  expect(ACCEPT).not.toContain("image/*");
});

describe("draftPhotos and draftAttachments", () => {
  const a = `/api/attachments/${"a".repeat(32)}.png`;
  const b = `/api/attachments/${"b".repeat(32)}.jpg`;
  const pdf = `/api/attachments/${"c".repeat(32)}.pdf`;

  test("photo lines become tiles in text order, with the uploading placeholder", () => {
    const text = `Two photos\n![image](${a})\n![uploading image 7…]()\nand\n![image](${b})`;
    expect(draftPhotos(text)).toEqual([
      { state: "done", src: a, token: `![image](${a})` },
      { state: "uploading", token: "![uploading image 7…]()" },
      { state: "done", src: b, token: `![image](${b})` },
    ]);
  });

  test("files are not photos, and photos are not files", () => {
    const text = `[Quote.pdf](${pdf})\n![image](${a})\n[Uploading x.pdf…](#upload-3)`;
    expect(draftPhotos(text).map((p) => p.token)).toEqual([`![image](${a})`]);
    expect(draftFiles(text).map((f) => f.token)).toEqual([`[Quote.pdf](${pdf})`, "[Uploading x.pdf…](#upload-3)"]);
  });

  test("outside images and plain text give no tiles", () => {
    expect(draftPhotos("![x](https://example.com/a.png)\n![](/api/attachments/abc.png)\nhello")).toEqual([]);
  });

  test("draftAttachments keeps photos and files in the order their lines appear", () => {
    const text = `![image](${a})\n[Quote.pdf](${pdf})\n![uploading image 2…]()`;
    expect(draftAttachments(text).map((x) => (x.kind === "photo" ? `photo:${x.photo.state}` : `file:${x.file.name}`)))
      .toEqual(["photo:done", "file:Quote.pdf", "photo:uploading"]);
  });
});

test("splitPhotos takes pictures out of a text, as the page and as the AI's prompt write them", () => {
  const n = `${"a".repeat(32)}.png`, src = `/api/attachments/${n}`;
  expect(splitPhotos(`Like this\n![image](${src})\n![x](/Users/me/data/attachments/${n})\nThanks`)).toEqual({ text: "Like this\nThanks", photos: [src, src] });
  expect(splitPhotos(`![image](${src})`)).toEqual({ text: "", photos: [src] });
  for (const text of ["  words \n\n ", "![x](https://a.b/c.png)", `[menu](${src})`]) expect(splitPhotos(text)).toEqual({ text, photos: [] });
  expect(photosInWords(`See ![image](${src}) now`)).toBe("See (picture) now");
});
