import { useLayoutEffect, useRef, type RefObject } from "react";

const gap = 6;
const inset = 8;

// Textareas don't expose a caret rectangle. Mirror wrapping only when the menu
// needs to share the editor. The marker starts at the current query's end.
function caretLine(el: HTMLTextAreaElement) {
  const css = getComputedStyle(el);
  const mirror = document.createElement("div");
  Object.assign(mirror.style, {
    position: "fixed", visibility: "hidden", top: "0", height: "0", overflow: "hidden",
    boxSizing: "border-box", width: el.clientWidth + "px", padding: css.padding,
    font: css.font, lineHeight: css.lineHeight, letterSpacing: css.letterSpacing,
    whiteSpace: css.whiteSpace, overflowWrap: css.overflowWrap, wordBreak: css.wordBreak, tabSize: css.tabSize,
  });
  const marker = document.createElement("span");
  mirror.textContent = el.value.slice(0, el.selectionEnd);
  marker.textContent = el.value.slice(el.selectionEnd) || "\u200b";
  mirror.append(marker);
  document.body.append(mirror);
  const offset = el.clientTop + marker.offsetTop;
  mirror.remove();
  return { offset, height: parseFloat(css.lineHeight) || parseFloat(css.fontSize) || el.clientHeight, width: el.clientWidth };
}

export function usePickerPosition(ref: RefObject<HTMLTextAreaElement | null>, open: boolean, query: { start: number; query: string } | null, active: number,
  kind: "guest" | "snippet" | "inline" | "slash") {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const menu = list.current;
    if (!open || !el || !menu) return;
    const viewport = window.visualViewport;
    menu.style.maxHeight = "";
    const limit = parseFloat(getComputedStyle(menu).maxHeight) || Infinity;
    const slash = kind === "slash" || kind === "inline";
    const minWidth = kind === "inline" ? 380 : slash ? 300 : 260;
    let line: ReturnType<typeof caretLine> | undefined;
    function place() {
      if (!el || !menu) return;
      const rect = el.getBoundingClientRect();
      const left = (viewport?.offsetLeft ?? 0) + inset;
      const available = (viewport?.width || window.innerWidth) - 2 * inset;
      const wide = kind !== "snippet" && available + 2 * inset < 720;
      const width = wide ? available : Math.min(slash ? 560 : 420, available, Math.max(minWidth, rect.width - 24));
      menu.style.width = width + "px";
      menu.style.left = Math.max(left, Math.min(rect.left + 12, left + available - width)) + "px";
      const start = (viewport?.offsetTop ?? 0) + inset;
      const end = start + (viewport?.height || window.innerHeight) - 2 * inset;
      let { top, bottom } = rect;
      if (Math.max(top - start, end - bottom) < limit + gap) {
        // Scrolling only moves the line. Re-measure wrapping on edits or a width change.
        if (line?.width !== el.clientWidth) line = caretLine(el);
        const y = rect.top + line.offset - el.scrollTop;
        top = Math.max(rect.top, y - line.height / 2);
        bottom = Math.min(rect.bottom, y + line.height);
      }
      const above = top - start > end - bottom;
      const edge = above ? Math.min(end, top - gap) : Math.max(start, bottom + gap);
      const room = above ? edge - start : end - edge;
      menu.style.maxHeight = Math.max(0, Math.min(limit, room)) + "px";
      menu.style.top = above ? "" : edge + "px";
      menu.style.bottom = above ? window.innerHeight - edge + "px" : "";
    }
    place();
    const scroll = (e: Event) => { if (e.target === document || (e.target instanceof Element && e.target.contains(el))) place(); };
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", place);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", place);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [open, ref, query, kind]);

  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, active]);
  return list;
}
