/**
 * Mermaid diagrams in messages. Markdown (Transcript.tsx) turns a ```mermaid code block into a `.diagram` box
 * (diagramBlocks); once the box is on the page, drawDiagrams draws it. The mermaid library is big, so it loads only
 * when a message has a diagram. Diagrams follow the light or dark theme and redraw when it changes. A tap on a drawing
 * (or its Full size button) opens it full size with zoom (DiagramZoom.tsx).
 */
import DOMPurify from "dompurify";
import { plainDiagram } from "./outsideText";
import { THEME_EVENT } from "../../app/theme";
export { endsInOpenFence } from "./diagramText";

/** MaximizeIcon from icons.tsx, as markup: these boxes are built as HTML, not React. */
const MAXIMIZE_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false" class="icon"><path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9"/></svg>';

/**
 * A ```mermaid block becomes: the drawing, then a row with "Show source" (opens the code with its Copy bar) and
 * "Full size" (shown once drawn). `writing`: the message still streams and its last block isn't closed yet, so that
 * block waits instead of failing on a half-written diagram. `guarded`: in text of alerts and Small jobs (outsideText.ts) a
 * diagram that could load something while it is drawn stays as its code. The buttons are wired in Markdown's click handler.
 */
export function diagramBlocks(doc: Document, writing = false, guarded = false) {
  const codes = [...doc.querySelectorAll("pre > code.language-mermaid")];
  const last = [...doc.querySelectorAll("pre")].pop();
  codes.forEach((code) => {
    if (guarded && !plainDiagram(code.textContent ?? "")) return;
    const pre = code.parentElement!;
    const el = (tag: string, cls: string, text?: string) => {
      const e = doc.createElement(tag);
      e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    };
    const box = el("div", "diagram");
    if (writing && pre === last) box.dataset.writing = "1";
    const view = el("div", "diagram-view", "Drawing diagram…");
    const bar = el("div", "diagram-bar");
    const srcBtn = el("button", "diagram-src-btn", "Show source");
    srcBtn.setAttribute("type", "button");
    srcBtn.setAttribute("aria-expanded", "false");
    const zoom = el("button", "diagram-zoom");
    zoom.setAttribute("type", "button");
    zoom.title = "Open full size";
    zoom.innerHTML = `${MAXIMIZE_SVG}<span>Full size</span>`;
    bar.append(srcBtn, zoom);
    const src = el("div", "diagram-src");
    pre.replaceWith(box);
    src.append(pre);
    box.append(view, bar, src);
  });
}

/** "Show source" / "Hide source" on a diagram box. */
export function toggleSource(box: Element, open = !box.classList.contains("src-open")) {
  box.classList.toggle("src-open", open);
  const btn = box.querySelector(".diagram-src-btn");
  btn?.setAttribute("aria-expanded", String(open));
  if (btn) btn.textContent = open ? "Hide source" : "Show source";
}

type Mermaid = typeof import("mermaid").default;
let lib: Promise<Mermaid> | undefined;
let configured = "";
let seq = 0;
/**
 * Drawings already made, by theme and source, so a message that re-renders (it streams, the chat refreshes) shows its
 * diagrams at once instead of drawing them again. Capped: oldest out first.
 */
const drawn = new Map<string, string>();
const DRAWN_MAX = 60;

/** The drawing uses the board's own colours and font, read from the tokens in styles.css. */
function themeVars() {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const dark = document.documentElement.dataset.theme === "dark";
  return {
    key: dark ? "dark" : "light",
    vars: {
      darkMode: dark,
      background: v("--surface"),
      fontFamily: getComputedStyle(document.body).fontFamily,
      primaryColor: v("--accent-soft"),
      primaryTextColor: v("--text"),
      primaryBorderColor: v("--accent"),
      secondaryColor: v("--info-soft"),
      tertiaryColor: v("--surface-2"),
      lineColor: v("--muted"),
      textColor: v("--text"),
      mainBkg: v("--accent-soft"),
      nodeBorder: v("--accent"),
      clusterBkg: v("--surface-2"),
      clusterBorder: v("--border"),
      edgeLabelBackground: v("--surface"),
      noteBkgColor: v("--warn-soft"),
      noteTextColor: v("--text"),
      noteBorderColor: v("--border-strong"),
      actorBkg: v("--accent-soft"),
      actorBorder: v("--accent"),
      actorTextColor: v("--text"),
      signalColor: v("--text"),
      signalTextColor: v("--text"),
    },
  };
}

async function mermaid(): Promise<Mermaid> {
  lib ??= import("mermaid").then((m) => m.default);
  const m = await lib;
  const { key, vars } = themeVars();
  if (configured !== key) {
    // strict: labels can't carry HTML or click handlers (message text is untrusted).
    m.initialize({ startOnLoad: false, securityLevel: "strict", theme: "base", themeVariables: vars, fontFamily: vars.fontFamily });
    configured = key;
  }
  return m;
}

// The drawing is sanitized again, as SVG only: no scripts, links that run code, forms or embedded pages.
const SVG_PURIFY = {
  USE_PROFILES: { svg: true, svgFilters: true, html: true },
  ADD_TAGS: ["foreignObject", "style"],
  FORBID_TAGS: ["form", "input", "button", "textarea", "select", "option", "iframe", "object", "embed", "script", "a"],
  FORBID_ATTR: ["action", "formaction"],
  HTML_INTEGRATION_POINTS: { foreignobject: true },
};

/** Draw every diagram box under `root` that isn't drawn yet in the current theme. */
export async function drawDiagrams(root: HTMLElement | null) {
  const boxes = [...(root?.querySelectorAll<HTMLElement>(".diagram:not([data-writing])") ?? [])];
  if (!boxes.length) return;
  let m: Mermaid;
  try {
    m = await mermaid();
  } catch {
    // The library didn't load (e.g. the page is older than the server after an upgrade): show the source instead.
    boxes.forEach((b) => failed(b, "Couldn't load the diagram drawer. Reload the page to try again."));
    return;
  }
  const key = configured;
  for (const box of boxes) {
    if (box.dataset.drawn === key) continue;
    box.dataset.drawn = key;
    const text = box.querySelector("pre")?.textContent ?? "";
    const view = box.querySelector<HTMLElement>(".diagram-view");
    if (!view) continue;
    try {
      const cacheKey = `${key}\n${text}`;
      let svg = drawn.get(cacheKey);
      if (svg === undefined) {
        svg = DOMPurify.sanitize((await m.render(`ck-diagram-${++seq}`, text)).svg, SVG_PURIFY) as unknown as string;
        drawn.set(cacheKey, svg);
        if (drawn.size > DRAWN_MAX) drawn.delete(drawn.keys().next().value!);
      }
      if (box.dataset.drawn !== key) continue; // the theme changed while drawing; the newer draw wins
      view.innerHTML = svg;
      view.setAttribute("role", "img");
      view.setAttribute("aria-label", "Diagram");
      box.classList.remove("failed");
      box.classList.add("drawn");
    } catch {
      failed(box, "Couldn't draw this diagram. Its source is below.");
    }
  }
}

function failed(box: HTMLElement, note: string) {
  box.classList.add("failed");
  box.classList.remove("drawn");
  const view = box.querySelector<HTMLElement>(".diagram-view");
  if (view) {
    view.textContent = note;
    view.removeAttribute("role");
  }
  toggleSource(box, true);
}

/** Redraw diagrams under `root` when the theme changes; returns the cleanup. */
export function redrawOnTheme(root: HTMLElement | null): () => void {
  if (!root?.querySelector(".diagram")) return () => {};
  const on = () => void drawDiagrams(root);
  window.addEventListener(THEME_EVENT, on);
  return () => window.removeEventListener(THEME_EVENT, on);
}
