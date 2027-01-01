import DOMPurify from "dompurify";
import { Marked } from "marked";
import { lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, copy, type ActivityEntry } from "../../lib/api";
import { ATTACHMENT_SRC, fileHref, fileKind, formatSize, isAudio, isStoredName, isVideo, opensInline, SENT_REPORT_MAX, sentAs } from "../../lib/attachText";
import { keepInside } from "./outsideText";
import { FileLinkContext, type FileLinks } from "../../lib/fileLinkContext";
import { useLookOnly } from "../../lib/lookOnly";
import { MAX_LINKED_IDS, TicketLinkContext, type TicketHit } from "../../lib/ticketLinkContext";
import { ticketIdsIn } from "../board/ticketLinks";
import { ticketChips } from "./ticketChips";
import { shortAddresses, ticketsInAddresses } from "./shortAddress";
import { audioLeft, paintAudio, seekAudio, toggleAudio } from "./audioPlayer";
import { drawAround, fullScreen, parkVideos, watchVideos } from "./videoPlayer";
import { diagramBlocks, drawDiagrams, endsInOpenFence, redrawOnTheme, toggleSource } from "./diagrams";
import { DiagramZoom } from "./DiagramZoom";
import { Modal } from "../../components/Modal";
import { PhotoViewer } from "../../components/PhotoViewer";
import { draftHtml, draftText } from "./draftText";
import { copyRich } from "../../lib/share";
import { tickBoxes } from "../../lib/tickBox";
import { codePath, fileSpots, inCommand } from "./filePaths";
import { opensNewTab } from "../../lib/links";
import { useLinkMenu } from "./LinkMenu";
import { ClaudeFace } from "./ConvTurn";
import { useUsdAsPlan } from "../../hooks/usePlanTotals";
import { sourceLabel, splitCommandMentions, type SlashCommand } from "./slashText";
import { TicketText } from "../../components/TicketText";

/** Loaded later: it imports from here, and so do the readers it uses. After a board update its old file is gone. */
const SentFile = lazy(() => import("../files/SentFile").catch(() => ({
  default: ({ name, onClose }: { stored: string; name: string; onClose: () => void }) => (
    <Modal title={name} onClose={onClose}><p role="status">Couldn't open this file here. Reload the page, or use Download on its card.</p></Modal>
  ),
})));

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c === "string" ? c : c?.text ?? "")).join("\n");
  return JSON.stringify(content, null, 2);
}

function toolLabel(block: any): string {
  const i = block.input ?? {};
  const arg = i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.description ?? i.path ?? i.query ?? "";
  return `${block.name}${arg ? `: ${String(arg).split("\n")[0]}` : ""}`;
}

// Transcript/comment text is untrusted (Claude output, repo content). No forms/inputs/styles: a
// disguised same-origin form could otherwise drive the local API, which runs Claude unattended.
/** Markdown whose tags stay as typed ("scheduled <time>"): instructions hold placeholders, which HTML would swallow. */
const asTyped = new Marked({ breaks: true, renderer: {
  ...tickBoxes,
  html({ text, block }) {
    const words = text.trimEnd().replace(/&/g, "&amp;").replace(/</g, "&lt;");
    return block ? `<p>${words.replace(/\n/g, "<br>")}</p>` : words;
  },
} });

const markdown = new Marked({ breaks: true, renderer: tickBoxes });

const PURIFY = {
  FORBID_TAGS: ["form", "input", "button", "textarea", "select", "option", "style", "iframe", "object", "embed"],
  FORBID_ATTR: ["style", "action", "formaction"],
  // The cards and links made below keep what a click opens in data-*: the text may never bring its own.
  ALLOW_DATA_ATTR: false,
};

const IMAGE_NAME = /\.(?:png|jpg|gif|webp)$/;

/** Ticket ids to link (found ones) and the board the page shows; absent outside the app (no TicketLinkContext). */
type TicketsShown = { found: ReadonlyMap<string, TicketHit>; board: string | null; names: boolean };

function thumbnails(html: string, commands?: SlashCommand[] | null, handles?: string[], files?: Set<string>, drafts?: boolean, writing?: boolean, tickets?: TicketsShown, guarded?: boolean, names?: ReadonlyMap<string, string>, wholeLinks?: boolean, look?: boolean, about?: FileLinks["about"]): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (guarded) keepInside(doc);
  if (look) boardLinks(doc);
  if (commands?.length) mentionChips(doc, commands);
  if (handles?.length) handleChips(doc, handles);
  // Pasted images: the UI URL, or the absolute file path Claude was given in its prompt (seen in the chat history).
  doc.querySelectorAll("img").forEach((img) => {
    const m = (img.getAttribute("src") ?? "").match(ATTACHMENT_SRC);
    if (!m || !IMAGE_NAME.test(m[1])) return;
    img.setAttribute("src", `/api/attachments/${m[1]}`);
    img.classList.add("attachment");
  });
  if (names) commandLinks(doc);
  // Clicking a link must not replace the board: open it in a new tab.
  doc.querySelectorAll("a").forEach((a) => {
    if (!opensNewTab(a.getAttribute("href"))) return;
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
  });
  fileCards(doc);
  if (files?.size) fileChips(doc, files, names, about);
  shortAddresses(doc, { drafts: !!drafts, whole: !!wholeLinks, tickets });
  if (tickets) ticketChips(doc, tickets.found, tickets.board, tickets.names);
  if (!names) foldPaths(doc);
  diagramBlocks(doc, writing, guarded);
  copyBars(doc);
  if (drafts) draftCards(doc);
  return doc.body.innerHTML;
}

/** On the page of someone a ticket was shared with, a link into the board (this Mac, or a ticket's address) opens
 *  nothing for them: its words stay. Files and other sites keep their link. */
const HERE = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;
const TICKET_HASH = /^#\/[^/]+\/t_\d{8}_/;
function boardLinks(doc: Document) {
  doc.querySelectorAll("a[href]").forEach((a) => {
    const href = a.getAttribute("href")!;
    if (ATTACHMENT_SRC.test(href)) return;
    let to: URL;
    try { to = new URL(href, location.origin); } catch { return; }
    if (to.origin !== location.origin && !HERE.test(to.hostname) && !TICKET_HASH.test(to.hash)) return;
    a.replaceWith(...a.childNodes);
  });
}

/** An address inside a typed-out command ("Run curl https://…") goes back to plain text. */
function commandLinks(doc: Document) {
  doc.querySelectorAll("a").forEach((a) => {
    let before = "";
    for (let n = a.previousSibling; n && n.nodeName !== "BR"; n = n.previousSibling) before = (n.textContent ?? "") + before;
    if (inCommand(before)) a.replaceWith(doc.createTextNode(a.textContent ?? ""));
  });
  doc.body.normalize();
}

/** Inline code (not code blocks) and prose outside links, where file paths are looked for (bare names too with `bare`). */
function pathSpots(doc: Document, bare: boolean) {
  const codes = [...doc.querySelectorAll("code")].filter((c) => !c.closest("pre, a"));
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const n = walker.currentNode as Text;
    if (n.nodeValue?.includes(bare ? "." : "/") && !n.parentElement?.closest("code, pre, a")) texts.push(n);
  }
  return { codes, texts };
}

/** The path a code span opens; with `names`, a name without a folder only opens the file listed for it. */
function codeTarget(code: string, names?: ReadonlyMap<string, string>): string | null {
  const p = codePath(code);
  return p && names && !p.includes("/") ? names.get(p) ?? null : p;
}

/** File paths a rendered message mentions, as written. */
function pathsIn(html: string, names?: ReadonlyMap<string, string>): string[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (names) commandLinks(doc);
  const { codes, texts } = pathSpots(doc, !!names);
  const out = new Set<string>();
  for (const c of codes) {
    const p = codeTarget(c.textContent ?? "", names);
    if (p) out.add(p);
  }
  for (const n of texts) for (const m of fileSpots(n.nodeValue ?? "", names)) out.add(m.path);
  return [...out];
}

/** Four or more file paths in one paragraph or list item fold into "N files" ("files and folders" with a folder among them; a tap opens them, see Markdown). */
export const FOLD_PATHS = 4;
function foldPaths(doc: Document) {
  const byParent = new Map<Element, Element[]>();
  // File chips, and paths in inline code that aren't chips (the file is gone, or outside a ticket).
  const items = [...doc.querySelectorAll("a.path-chip, code")]
    .filter((el) => el.tagName === "A" || (!el.closest("pre, a") && !!codePath(el.textContent ?? "")));
  for (const el of items) {
    const p = el.parentElement;
    if (p && !p.closest(".path-fold")) byParent.set(p, [...(byParent.get(p) ?? []), el]);
  }
  for (const [parent, chips] of byParent) {
    if (chips.length < FOLD_PATHS) continue;
    const nodes = [...parent.childNodes];
    const from = nodes.indexOf(chips[0]);
    const to = nodes.indexOf(chips[chips.length - 1]);
    const fold = doc.createElement("span");
    fold.className = "path-fold";
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "path-fold-btn";
    btn.setAttribute("aria-expanded", "false");
    const folders = chips.some((c) => (c as HTMLElement).dataset.folder || c.textContent?.endsWith("/"));
    btn.textContent = `${chips.length} ${folders ? "files and folders" : "files"}`;
    const list = doc.createElement("span");
    list.className = "path-fold-list";
    parent.insertBefore(fold, nodes[from]);
    for (const n of nodes.slice(from, to + 1)) list.append(n);
    fold.append(btn, list);
  }
}

/** A path's last `n` parts: ("/a/b/c.md", 2) is "b/c.md". */
const lastParts = (path: string, n: number) => path.split("/").slice(-n).join("/");

/**
 * What a link to a file shows: a full address (from "/" or "~") only its name, with as many folders as tell it apart from
 * the message's other files of that name. A short project path stays, since its folder says something.
 */
function shownPath(path: string, all: Iterable<string>): string {
  if (!/^[/~]/.test(path)) return path;
  if (path.endsWith("/")) return `${shownPath(path.slice(0, -1), all)}/`;
  const twins = [...all].filter((p) => p !== path && lastParts(p, 1) === lastParts(path, 1));
  const parts = path.split("/").length;
  let n = 1;
  while (n < parts && twins.some((p) => lastParts(p, n) === lastParts(path, n))) n++;
  return lastParts(path, n);
}

/**
 * Paths of files and folders that exist become links that open them (FileViewer.tsx, linkRows.tsx). A full address shows its file's name; the
 * folder before it stays in the text unseen (.path-dir), so Copy and selected words still give the whole address. Long
 * paths break after a "/".
 */
function fileChips(doc: Document, files: Set<string>, names?: ReadonlyMap<string, string>, about?: FileLinks["about"]) {
  const breakable = (text: string) => {
    const frag = doc.createDocumentFragment();
    text.split(/(?<=\/)/).forEach((part, i) => {
      if (i) frag.append(doc.createElement("wbr"));
      frag.append(part);
    });
    return frag;
  };
  /** The link's text: `path` as `written` or, for a full address, its unseen folder and then its short form. */
  const chip = (path: string, written: string, code?: Element) => {
    // A bare name ("Try this") stands for a full address, but isn't written as one.
    const short = /^[/~]/.test(written) ? shownPath(path, inText) : written;
    const whole = short === written || short === path;
    const a = doc.createElement("a");
    a.className = "path-chip";
    a.href = "#";
    a.dataset.path = path;
    // Its menu says the address, and what it is.
    if (!about?.(path)) a.title = `Open ${path}`;
    if (about?.(path)?.kind === "folder") a.dataset.folder = "1";
    if (!whole) {
      // Before the code letters' box, not in it: at the end of a line the box would leave a stray edge there.
      const dir = doc.createElement("span");
      dir.className = "path-dir";
      dir.textContent = path.slice(0, -short.length);
      a.append(dir);
    }
    const text = breakable(whole ? written : short);
    if (code) code.replaceChildren(text);
    a.append(code ?? text);
    return a;
  };
  const { codes, texts } = pathSpots(doc, !!names);
  // The files this message links, to tell those with one name apart.
  const inText = new Set<string>();
  for (const c of codes) {
    const p = codeTarget(c.textContent ?? "", names);
    if (p && files.has(p)) inText.add(p);
  }
  for (const n of texts) for (const m of fileSpots(n.nodeValue ?? "", names)) if (files.has(m.path)) inText.add(m.path);
  for (const c of codes) {
    const p = codeTarget(c.textContent ?? "", names);
    if (!p || !files.has(p)) continue;
    const spot = doc.createTextNode("");
    c.replaceWith(spot);
    spot.replaceWith(chip(p, c.textContent ?? "", c));
  }
  for (const node of texts) {
    const text = node.nodeValue ?? "";
    const hits = fileSpots(text, names).filter((m) => files.has(m.path));
    if (!hits.length) continue;
    const frag = doc.createDocumentFragment();
    let last = 0;
    for (const m of hits) {
      frag.append(text.slice(last, m.at), chip(m.path, m.written));
      last = m.at + m.written.length;
    }
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

/** Lines, corners and blocks that draw a folder tree or a table: they only line up in code letters. */
const DRAWN = /[\u2500-\u259f]/;

/** A block with no language, or marked text: usually a message to copy, so it wraps like one (.code-block.wraps). */
function isMessage(pre: Element): boolean {
  const lang = /(?:^|\s)language-(\S+)/.exec(pre.querySelector("code")?.className ?? "")?.[1];
  return (!lang || lang === "text") && !DRAWN.test(pre.textContent ?? "");
}

/** Code blocks get a "Copy text" bar underneath. Added after sanitizing, so PURIFY's button ban doesn't strip it. */
function copyBars(doc: Document) {
  doc.querySelectorAll("pre").forEach((pre) => {
    const box = doc.createElement("div");
    box.className = isMessage(pre) ? "code-block wraps" : "code-block";
    const bar = doc.createElement("button");
    bar.type = "button";
    bar.className = "code-copy";
    bar.textContent = "Copy text";
    pre.replaceWith(box);
    box.append(pre, bar);
  });
}

/**
 * Claude's replies: a quote (usually a message it drafted for the user to send) becomes a card with a "Draft" label and
 * its own Copy button, which copies only the quote. Quotes inside quotes stay part of their card.
 */
function draftCards(doc: Document) {
  doc.querySelectorAll("blockquote").forEach((q) => {
    if (q.parentElement?.closest("blockquote")) return;
    const card = doc.createElement("div");
    card.className = "draft-card";
    const head = doc.createElement("div");
    head.className = "draft-head";
    const label = doc.createElement("span");
    label.className = "draft-label";
    label.textContent = "Draft";
    const bar = doc.createElement("button");
    bar.type = "button";
    bar.className = "draft-copy";
    bar.textContent = "Copy";
    bar.title = "Copy this draft";
    head.append(label, bar);
    q.replaceWith(card);
    card.append(head, q);
  });
}

/** Text of a code block as written: marked ends every block with a newline that isn't part of it. */
export function codeText(raw: string): string {
  return raw.replace(/\n$/, "");
}

async function copyCode(bar: HTMLButtonElement) {
  const pre = bar.parentElement?.querySelector("pre");
  if (!pre) return;
  copied(bar, await copy(codeText(pre.textContent ?? "")), "Copy text");
}

async function copyDraft(bar: HTMLButtonElement) {
  const quote = bar.closest(".draft-card")?.querySelector("blockquote");
  if (!quote) return;
  copied(bar, await copyRich(draftHtml(quote), draftText(quote)), "Copy");
}

/** A copy button says it worked (or not) for a moment, then goes back to `idle`. */
function copied(bar: HTMLButtonElement, ok: boolean, idle: string) {
  bar.textContent = ok ? "Copied ✓" : "Couldn't copy";
  bar.classList.toggle("done", ok);
  bar.classList.toggle("failed", !ok);
  clearTimeout(Number(bar.dataset.timer));
  bar.dataset.timer = String(setTimeout(() => {
    bar.textContent = idle;
    bar.classList.remove("done", "failed");
  }, ok ? 1500 : 2500));
}

/** Play and Pause of a recording's button (as PauseIcon in components/icons.tsx); its class says which one shows. */
const PLAYER_ICONS = '<svg class="icon play" width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 3l8 5-8 5z" fill="currentColor"/></svg>'
  + '<svg class="icon pause" width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 3.5v9M10.5 3.5v9"/></svg>';

const SMALL_ICON = (size: number, d: string) => `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

/**
 * Links to attached files become cards: type tile, name, "PDF · 2.4 MB" (the size is filled in after render)
 * and a Download button. Clicking shows a page or a report over the chat (SentFile.tsx), opens PDFs, images and other text
 * in a new tab and downloads Office files. A recording has a play button in the tile's place and, once played, a slider (audioPlayer.ts).
 * A video plays in its card, as wide as the message (videoPlayer.ts).
 */
function fileCards(doc: Document) {
  doc.querySelectorAll("a").forEach((a) => {
    const m = (a.getAttribute("href") ?? "").match(ATTACHMENT_SRC);
    if (!m) return;
    const stored = m[1];
    const name = (a.textContent ?? "").trim() || stored;
    const kind = fileKind(name.includes(".") ? name : stored);
    const el = (tag: string, cls: string, text?: string) => {
      const e = doc.createElement(tag);
      e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    };
    const card = el("span", "file-card");
    card.dataset.stored = stored;
    card.dataset.name = name;
    card.dataset.type = kind.type;
    const dl = el("a", "file-btn", "⤓") as HTMLAnchorElement;
    dl.href = fileHref(stored, name, true);
    dl.setAttribute("download", name);
    dl.title = "Download";
    dl.setAttribute("aria-label", `Download ${name}`);
    if (isAudio(stored)) {
      card.classList.add("audio");
      card.dataset.type = "Audio";
      const play = el("button", "audio-play") as HTMLButtonElement;
      play.type = "button";
      play.setAttribute("aria-label", `Play ${name}`);
      play.innerHTML = PLAYER_ICONS;
      const label = el("span", "file-name", name);
      label.title = name;
      const note = el("span", "file-size audio-note");
      note.setAttribute("role", "status");
      const words = el("span", "file-meta");
      words.append(label, el("span", "file-size", "Audio"), note);
      const slider = el("input", "") as HTMLInputElement;
      for (const [k, v] of [["type", "range"], ["min", "0"], ["max", "1"], ["step", "1"], ["value", "0"], ["aria-label", `Position in ${name}`]]) slider.setAttribute(k, v);
      const seek = el("span", "audio-seek");
      seek.hidden = true;
      seek.append(slider, el("span", "audio-time"));
      card.append(play, words, dl, seek);
      a.replaceWith(card);
      return;
    }
    if (isVideo(stored)) {
      card.classList.add("video");
      card.dataset.type = "Video";
      const video = el("video", "");
      // The first moment as the picture: an iPhone shows none without a place to start from.
      for (const [k, v] of [["controls", ""], ["playsinline", ""], ["preload", "metadata"], ["aria-label", name], ["src", `${fileHref(stored, name)}#t=0.001`]]) video.setAttribute(k, v);
      const label = el("span", "file-name", name);
      label.title = name;
      const note = el("span", "file-size video-note");
      note.setAttribute("role", "status");
      const words = el("span", "file-meta");
      words.append(label, el("span", "file-size", "Video"), note);
      const full = el("button", "video-full") as HTMLButtonElement;
      full.type = "button";
      full.innerHTML = `${SMALL_ICON(16, "M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10")}Full screen`;
      dl.innerHTML = SMALL_ICON(18, "M8 2.5v7.5M4.8 7l3.2 3.2L11.2 7M3 13h10");
      card.append(video, el("span", "file-tile", kind.tile), words, full, dl);
      a.replaceWith(card);
      return;
    }
    const open = el("a", "file-open") as HTMLAnchorElement;
    open.href = fileHref(stored, name);
    if (opensInline(stored)) {
      open.target = "_blank";
      open.rel = "noopener noreferrer";
    } else open.setAttribute("download", name);
    open.title = name;
    const meta = el("span", "file-meta");
    meta.append(el("span", "file-name", name), el("span", "file-size", kind.type));
    open.append(el("span", `file-tile ${kind.cls}`, kind.tile), meta);
    card.append(open, dl);
    a.replaceWith(card);
  });
  // Cards on consecutive lines sit in one wrapping row instead of one per line.
  doc.querySelectorAll(".file-card + br").forEach((br) => {
    let next = br.nextSibling;
    while (next && next.nodeType === 3 && !next.textContent?.trim()) next = next.nextSibling;
    if (next instanceof Element && next.classList.contains("file-card")) br.remove();
  });
}

/** Fill in the file cards' sizes ("PDF · 2.4 MB") once they are in the page. */
function fillSizes(root: HTMLElement | null) {
  root?.querySelectorAll<HTMLElement>(".file-card[data-stored]").forEach((card) => {
    if (!isStoredName(card.dataset.stored)) return;
    void api.attachmentSize(card.dataset.stored).then((n) => {
      const line = card.querySelector(".file-size");
      if (n !== null) card.dataset.size = String(n);
      if (n !== null && line) line.textContent = `${card.dataset.type} · ${formatSize(n)}`;
    });
  });
}

/** `/name` of a known skill or command in prose (not code or links) becomes a chip; hover tells what it is. */
function mentionChips(doc: Document, commands: SlashCommand[]) {
  const byName = new Map(commands.map((c) => [c.name, c]));
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const text = node.nodeValue ?? "";
    if (!text.includes("/") || node.parentElement?.closest("code, pre, a")) continue;
    const parts = splitCommandMentions(text, (n) => byName.has(n));
    if (parts.every((p) => typeof p === "string")) continue;
    const frag = doc.createDocumentFragment();
    for (const p of parts) {
      if (typeof p === "string") { frag.append(p); continue; }
      const c = byName.get(p.name)!;
      const chip = doc.createElement("span");
      chip.className = "cmd-chip mention";
      chip.textContent = `/${p.name}`;
      chip.title = `${c.kind === "skill" ? "Skill" : "Command"} · ${sourceLabel(c)}${c.description ? `\n${c.description}` : ""}`;
      frag.append(chip);
    }
    node.replaceWith(frag);
  }
}

/** `@handle` of a huddle participant (or @all) in prose (not code or links) becomes a chip. */
function handleChips(doc: Document, handles: string[]) {
  const known = new Set(handles.map((h) => h.toLowerCase()));
  const re = /(^|[^\w@./-])@([a-z0-9][a-z0-9_-]*)/gi;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const text = node.nodeValue ?? "";
    if (!text.includes("@") || node.parentElement?.closest("code, pre, a")) continue;
    const frag = doc.createDocumentFragment();
    let last = 0;
    for (const m of text.matchAll(re)) {
      const name = m[2].replace(/[-_]+$/, "");
      if (!known.has(name.toLowerCase())) continue;
      const at = m.index! + m[1].length;
      frag.append(text.slice(last, at));
      const chip = doc.createElement("span");
      chip.className = name.toLowerCase() === "you" ? "at-chip me" : "at-chip";
      chip.textContent = `@${name}`;
      frag.append(chip);
      last = at + 1 + name.length;
    }
    if (!last) continue;
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

const NO_TICKETS: ReadonlyMap<string, TicketHit> = new Map();
const sameHits = (a: ReadonlyMap<string, TicketHit>, b: ReadonlyMap<string, TicketHit>) =>
  a.size === b.size && [...b].every(([id, h]) => a.get(id) === h);

/**
 * `commands`: `/name` mentions of these render as chips (ticket descriptions). `handles`: `@handle` mentions (huddles).
 * `drafts`: Claude's replies, where a quote becomes a Draft card with its own Copy button.
 * `guarded`: text written by alerts or Small jobs, where nothing may load from another address (outsideText.ts).
 * `names`: a short line that says what to open ("Try this"): the files a bare name may open ("cost.md"), by name. Commands
 * in it stay plain text, and many files keep their sentence instead of folding.
 * `wholeLinks`: a saved document, a description or instructions, where long addresses stay as written (shortAddress.ts).
 * `tagsAsTyped`: a schedule's instructions, where <time> is a placeholder and no HTML is meant.
 */
export function Markdown({ text, commands, handles, drafts, guarded, tagsAsTyped, names, wholeLinks }: { text: string; commands?: SlashCommand[] | null; handles?: string[]; drafts?: boolean; guarded?: boolean; tagsAsTyped?: boolean; names?: ReadonlyMap<string, string>; wholeLinks?: boolean }) {
  const links = useContext(FileLinkContext);
  const look = useLookOnly();
  const clean = useMemo(() => DOMPurify.sanitize((tagsAsTyped ? asTyped : markdown).parse(text, { async: false }) as string, PURIFY), [text, tagsAsTyped]);
  // Inside a ticket, paths of files that exist become chips; they show once the board says which exist.
  const wanted = useMemo(() => (links ? pathsIn(clean, names) : []), [clean, links, names]);
  const [files, setFiles] = useState<Set<string> | undefined>();
  useEffect(() => {
    if (!links || !wanted.length) return setFiles(undefined);
    let live = true;
    void links.find(wanted).then((s) => { if (live) setFiles(s.size ? s : undefined); });
    return () => { live = false; };
  }, [links, wanted.join("\n")]);
  // Ticket ids become links with their title once the board says which are tickets (one request for the whole page).
  const tickets = useContext(TicketLinkContext);
  const ids = useMemo(() => (tickets ? [...new Set([...ticketIdsIn(clean), ...ticketsInAddresses(clean)])].slice(0, MAX_LINKED_IDS) : []), [clean, tickets]);
  const [found, setFound] = useState<ReadonlyMap<string, TicketHit>>(() => tickets?.known(ids) ?? NO_TICKETS);
  useEffect(() => {
    if (!tickets || !ids.length) return setFound(NO_TICKETS);
    let live = true;
    const take = (m: ReadonlyMap<string, TicketHit>) => setFound((old) => (sameHits(old, m) ? old : m));
    take(tickets.known(ids));
    void tickets.find(ids).then((m) => { if (live) take(m); });
    return () => { live = false; };
  }, [tickets, ids.join(" ")]);
  const board = tickets?.board ?? null;
  const byName = !!tickets?.names;
  const shown = useMemo(() => (tickets && ids.length ? { found, board, names: byName } : undefined), [tickets, ids.length > 0, found, board, byName]);
  const writing = useMemo(() => endsInOpenFence(text), [text]);
  const html = useMemo(() => thumbnails(clean, commands, handles, files, drafts, writing, shown, guarded, names, wholeLinks, look, links?.about), [clean, commands, handles?.join(" "), files, drafts, writing, shown, guarded, names, wholeLinks, look, links]);
  const [zoomed, setZoomed] = useState<HTMLElement | null>(null);
  // A photo opened from this text: the viewer steps through this message's photos.
  const [photos, setPhotos] = useState<{ srcs: string[]; at: number } | null>(null);
  const [sent, setSent] = useState<{ stored: string; name: string } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  // A message with a video is drawn by `drawAround`, not by React, which would take the playing video away.
  const films = useMemo(() => html.includes('class="file-card video"'), [html]);
  useLayoutEffect(() => {
    if (films) drawAround(ref.current!, html);
  }, [films, html]);
  useLayoutEffect(() => {
    if (!films) return;
    watchVideos();
    const root = ref.current!;
    return () => parkVideos(root);
  }, [films]);
  const linkMenu = useLinkMenu(ref, { links, look, html });
  useEffect(() => fillSizes(ref.current), [html]);
  // New cards show what already plays, before anyone sees them; the sound itself is never part of the page.
  useLayoutEffect(() => {
    paintAudio(ref.current);
    return audioLeft;
  }, [html]);
  useEffect(() => {
    void drawDiagrams(ref.current);
    return redrawOnTheme(ref.current);
  }, [html]);
  return (
    <>
    <div key={films ? "films" : "text"} ref={ref} className="md" {...(films ? {} : { dangerouslySetInnerHTML: { __html: html } })} {...linkMenu.handlers}
      onDoubleClick={(e) => { if ((e.target as HTMLElement).closest(".file-card.audio, .file-card.video, .code-copy, .draft-copy, .path-chip, .tk-link, .path-fold-btn, .diagram")) e.stopPropagation(); }}
      onInput={(e) => {
        const slider = e.target as HTMLInputElement;
        const card = slider.closest<HTMLElement>(".file-card.audio");
        if (isStoredName(card?.dataset.stored)) seekAudio(card!.dataset.stored!, Number(slider.value));
      }}
      onClick={(e) => {
        const recording = (e.target as HTMLElement).closest<HTMLElement>(".file-card.audio, .file-card.video");
        if (recording) {
          e.stopPropagation(); // e.g. a click on the ticket description opens its editor
          if ((e.target as HTMLElement).closest(".audio-play") && isStoredName(recording.dataset.stored)) toggleAudio(recording.dataset.stored);
          if ((e.target as HTMLElement).closest(".video-full")) fullScreen(recording);
          return;
        }
        const given = (e.target as HTMLElement).closest<HTMLElement>(".file-open");
        const file = given?.closest<HTMLElement>(".file-card");
        const as = isStoredName(file?.dataset.stored) ? sentAs(file!.dataset.stored!) : null;
        // Cmd/Ctrl/Shift-click keeps the browser's own way, and so does a report too big to draw here.
        if (as && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) && !(as === "report" && Number(file!.dataset.size) > SENT_REPORT_MAX)) {
          e.stopPropagation(); // e.g. a click on the ticket description opens its editor
          e.preventDefault();
          given!.focus({ preventScroll: true }); // Safari doesn't on a click, and the window gives the keyboard back to it
          setSent({ stored: file!.dataset.stored!, name: file!.dataset.name! });
          return;
        }
        const srcBtn = (e.target as HTMLElement).closest(".diagram-src-btn");
        if (srcBtn) {
          e.stopPropagation();
          toggleSource(srcBtn.closest(".diagram")!);
          return;
        }
        // A drawn diagram, or its Full size button, opens it full size.
        const diagram = (e.target as HTMLElement).closest<HTMLElement>(".diagram-zoom, .diagram.drawn .diagram-view")?.closest(".diagram");
        if (diagram) {
          const view = diagram.querySelector<HTMLElement>(".diagram-view");
          if (view?.querySelector("svg")) {
            e.stopPropagation();
            setZoomed(view);
            return;
          }
        }
        const draft = (e.target as HTMLElement).closest<HTMLButtonElement>(".draft-copy");
        if (draft) {
          e.stopPropagation();
          void copyDraft(draft);
          return;
        }
        const bar = (e.target as HTMLElement).closest<HTMLButtonElement>(".code-copy");
        if (bar) {
          e.stopPropagation(); // e.g. a click on the ticket description opens its editor
          void copyCode(bar);
          return;
        }
        const fold = (e.target as HTMLElement).closest<HTMLButtonElement>(".path-fold-btn");
        if (fold) {
          e.stopPropagation();
          const open = fold.getAttribute("aria-expanded") !== "true";
          fold.setAttribute("aria-expanded", String(open));
          fold.parentElement?.classList.toggle("open", open);
          return;
        }
        const tk = (e.target as HTMLElement).closest<HTMLAnchorElement>("a.tk-link");
        if (tk) {
          e.stopPropagation(); // e.g. a click on the ticket description opens its editor
          // Cmd/Ctrl/Shift-click keeps the browser's own way (a new tab or window at the ticket's address).
          if (!tickets || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          const from = location.hash;
          tickets.open(tk.dataset.ticket!, tk.dataset.board!);
          // Its address named a tab or a file in the ticket: the ticket reads that from the page's address as it opens.
          const to = tk.getAttribute("href")!;
          if (to.includes("?") && location.hash !== from && to.startsWith(`${location.hash}?`)) history.replaceState(history.state, "", to);
          return;
        }
        if (linkMenu.click(e)) return;
        const chip = (e.target as HTMLElement).closest<HTMLElement>(".path-chip");
        if (chip && links) {
          e.preventDefault();
          e.stopPropagation();
          links.open(chip.dataset.path!);
          return;
        }
        const img = e.target as HTMLElement;
        if (img.tagName === "IMG" && img.classList.contains("attachment")) {
          e.stopPropagation(); // e.g. a click on the ticket description opens its editor
          e.preventDefault(); // a photo inside a link: the viewer only, not the link too
          // Cmd/Ctrl/Shift-click keeps opening the photo in a new tab.
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return void window.open(img.getAttribute("src")!, "_blank", "noopener");
          const all = Array.from(e.currentTarget.querySelectorAll<HTMLImageElement>("img.attachment"));
          setPhotos({ srcs: all.map((i) => i.getAttribute("src")!), at: Math.max(0, all.indexOf(img as HTMLImageElement)) });
        }
      }} />
    {linkMenu.menu}
    {zoomed && <DiagramZoom view={zoomed} onClose={() => setZoomed(null)} />}
    {photos && <PhotoViewer photos={photos.srcs} start={photos.at} onClose={() => setPhotos(null)} />}
    {sent && <Suspense fallback={null}><SentFile {...sent} onClose={() => setSent(null)} /></Suspense>}
    </>
  );
}

function Event({ ev }: { ev: any }) {
  if (ev.type === "system" && ev.subtype === "init") {
    return <div className="ev ev-system">Chat started · {ev.model ?? "claude"} · <code>{ev.cwd}</code></div>;
  }
  if (ev.type === "assistant") {
    const blocks: any[] = ev.message?.content ?? [];
    return (
      <>
        {blocks.map((b, i) => {
          if (b.type === "text" && b.text?.trim()) {
            return <div key={i} className="ev ev-text"><Markdown text={b.text.replace(/^.*CKANBAN_RESULT:.*$/m, "").trim()} /></div>;
          }
          if (b.type === "tool_use") {
            return (
              <details key={i} className="ev ev-tool">
                <summary>{toolLabel(b)}</summary>
                <pre><TicketText noTitle text={JSON.stringify(b.input, null, 2)} /></pre>
              </details>
            );
          }
          if (b.type === "thinking" && b.thinking) {
            return (
              <details key={i} className="ev ev-thinking">
                <summary>Thinking</summary>
                <pre>{b.thinking}</pre>
              </details>
            );
          }
          return null;
        })}
      </>
    );
  }
  if (ev.type === "user") {
    const blocks: any[] = Array.isArray(ev.message?.content) ? ev.message.content : [];
    return (
      <>
        {blocks.filter((b) => b.type === "tool_result").map((b, i) => {
          const out = textOf(b.content);
          return (
            <details key={i} className={`ev ev-result ${b.is_error ? "is-error" : ""}`}>
              <summary>{b.is_error ? "Tool error" : "Result"} · {out.split("\n").length} lines</summary>
              <pre><TicketText noTitle text={out.length > 8000 ? out.slice(0, 8000) + "\n…(truncated)" : out} /></pre>
            </details>
          );
        })}
      </>
    );
  }
  if (ev.type === "result") {
    const secs = typeof ev.duration_ms === "number" ? `${Math.round(ev.duration_ms / 1000)}s` : null;
    return (
      <div className={`ev ev-footer ${ev.is_error ? "is-error" : ""}`}>
        {ev.is_error ? "Run ended with error" : "Run finished"}
        {secs && ` · ${secs}`}
        {typeof ev.total_cost_usd === "number" && <RunPlan usd={ev.total_cost_usd} />}
        {typeof ev.num_turns === "number" && ` · ${ev.num_turns} turns`}
      </div>
    );
  }
  return null;
}

/** " · ≈ 0.8% of 5-hour window": the run's share of the 5-hour plan window, at the recent rate; nothing before there is one. */
function RunPlan({ usd }: { usd: number }) {
  const text = useUsdAsPlan()(usd);
  return text ? <span title="About this much of your 5-hour plan window, estimated from what the run reported"> · {text}</span> : null;
}

export function Transcript({ entries, live }: { entries: ActivityEntry[]; live: boolean }) {
  const endRef = useRef<HTMLDivElement>(null);
  const runs = useMemo(() => {
    const m = new Map<number, ActivityEntry[]>();
    for (const e of entries) {
      if (!m.has(e.run)) m.set(e.run, []);
      m.get(e.run)!.push(e);
    }
    return [...m.entries()];
  }, [entries]);

  useEffect(() => {
    if (live) endRef.current?.scrollIntoView({ block: "nearest" });
  }, [entries.length, live]);

  if (!entries.length) return <div className="muted">No runs yet.</div>;
  return (
    <div className="transcript">
      {runs.map(([run, evs]) => (
        <div key={run} className="run">
          <div className="run-head">
            Run {run} <span className="muted">· {new Date(evs[0].at).toLocaleString()}</span>
          </div>
          {evs.map((e, i) => <Event key={i} ev={e.event} />)}
        </div>
      ))}
      {live && <div className="ev ev-live"><ClaudeFace mood="working" size={24} /> Working…</div>}
      <div ref={endRef} />
    </div>
  );
}
