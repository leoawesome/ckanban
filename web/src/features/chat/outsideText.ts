/**
 * Text written by alerts and Small jobs (explanations, simpler wording, an automation's summary) can be steered by text
 * from outside, and a picture's address can carry what the AI read to a stranger as soon as the page shows it. So in
 * such text (`Markdown guarded`) nothing loads from another address: a picture becomes a plain link, and everything else
 * that fetches by itself is taken out. The board's own pictures still show. Ordinary chats are not changed.
 */

/** Taken out whole: drawings and formulas have too many ways to load something, the others exist to. */
const LOADERS = "svg, math, style, link, base, meta, iframe, object, embed, frame, portal";
/** Attributes a browser fetches by itself, besides `src`. */
const FETCHES = ["style", "srcset", "sizes", "poster", "background", "lowsrc", "dynsrc", "ping"];

function addressOf(src: string | null): URL | null {
  try {
    return src?.trim() ? new URL(src, location.href) : null;
  } catch {
    return null;
  }
}

/** `doc`: sanitized (DOMPurify) and not on the page yet, so nothing in it has loaded. */
export function keepInside(doc: Document) {
  doc.querySelectorAll(LOADERS).forEach((el) => el.remove());
  doc.querySelectorAll("img, video, audio, source, track").forEach((el) => {
    const url = addressOf(el.getAttribute("src") ?? el.querySelector("[src]")?.getAttribute("src") ?? null);
    if (el.tagName === "IMG" && (url?.origin === location.origin || url?.protocol === "data:")) return;
    // Its parts (<source>, <track>) go with the video; its address was read above.
    if (el.tagName === "SOURCE" || el.tagName === "TRACK" || !url || !/^https?:$/.test(url.protocol)) {
      el.replaceWith(doc.createTextNode(el.getAttribute("alt") ?? ""));
      return;
    }
    const words = `${el.getAttribute("alt")?.trim() || (el.tagName === "IMG" ? "picture" : "video or sound")} (${url.host})`;
    // No link inside a link.
    const link = doc.createElement(el.closest("a") ? "span" : "a");
    link.textContent = words;
    link.title = url.href;
    if (link.tagName === "A") link.setAttribute("href", url.href);
    el.replaceWith(link);
  });
  doc.querySelectorAll("*").forEach((el) => FETCHES.forEach((a) => el.removeAttribute(a)));
}

/** Whether a diagram's source is only boxes and words: no address, style from elsewhere, setting or coded letter. */
export const plainDiagram = (source: string) => !/\/\/|\\|https?|url|import|src|href|ima?ge?|css|&|#\w+;|%%\{|@\{|^\s*---\s*$/im.test(source);
