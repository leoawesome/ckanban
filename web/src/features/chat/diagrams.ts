/**
 * Mermaid diagrams in messages. Markdown (Transcript.tsx) turns a ```mermaid code block into a `.diagram` box
 * (diagramBlocks); once the box is on the page, drawDiagrams draws it. The mermaid library is big, so it loads only
 * when a message has a diagram. Diagrams follow the light or dark theme and redraw when it changes.
 */
import DOMPurify from "dompurify";
import { THEME_EVENT } from "../../app/theme";

/** A ```mermaid block becomes: the drawing, then "Show source" that opens the code (with its Copy bar). */
export function diagramBlocks(doc: Document) {
  doc.querySelectorAll("pre > code.language-mermaid").forEach((code) => {
    const pre = code.parentElement!;
    const box = doc.createElement("div");
    box.className = "diagram";
    const view = doc.createElement("div");
    view.className = "diagram-view";
    view.textContent = "Drawing diagram…";
    const src = doc.createElement("details");
    src.className = "diagram-src";
    const summary = doc.createElement("summary");
    summary.textContent = "Show source";
    pre.replaceWith(box);
    src.append(summary, pre);
    box.append(view, src);
  });
}

type Mermaid = typeof import("mermaid").default;
let lib: Promise<Mermaid> | undefined;
let configured = "";
let seq = 0;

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
  const boxes = [...(root?.querySelectorAll<HTMLElement>(".diagram") ?? [])];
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
      const { svg } = await m.render(`ck-diagram-${++seq}`, text);
      if (box.dataset.drawn !== key) continue; // the theme changed while drawing; the newer draw wins
      view.innerHTML = DOMPurify.sanitize(svg, SVG_PURIFY) as unknown as string;
      view.setAttribute("role", "img");
      view.setAttribute("aria-label", "Diagram");
      box.classList.remove("failed");
    } catch {
      failed(box, "Couldn't draw this diagram. Its source is below.");
    }
  }
}

function failed(box: HTMLElement, note: string) {
  box.classList.add("failed");
  const view = box.querySelector<HTMLElement>(".diagram-view");
  if (view) {
    view.textContent = note;
    view.removeAttribute("role");
  }
  box.querySelector("details")?.setAttribute("open", "");
}

/** Redraw diagrams under `root` when the theme changes; returns the cleanup. */
export function redrawOnTheme(root: HTMLElement | null): () => void {
  if (!root?.querySelector(".diagram")) return () => {};
  const on = () => void drawDiagrams(root);
  window.addEventListener(THEME_EVENT, on);
  return () => window.removeEventListener(THEME_EVENT, on);
}
