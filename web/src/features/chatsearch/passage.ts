import { wordHits } from "./chatHits";

// Only visit this message's body. Keep inline Markdown together, but separate adjacent
// blocks so a paragraph ending in a letter doesn't hide the next word start.
function matchPassage(body: HTMLElement, query: string) {
  const parts: { node: Text; offset: number }[] = [];
  let text = "";
  function visit(el: Element) {
    const block = el.matches("p,li,pre,blockquote,td,th,h1,h2,h3,h4,h5,h6,div,br");
    if (block) text += "\n";
    for (const child of el.childNodes) {
      if (child.nodeType === 3) {
        parts.push({ node: child as Text, offset: text.length });
        text += child.textContent;
      } else if (child.nodeType === 1 && !(child as Element).matches("button,[hidden],[aria-hidden=true]")) {
        visit(child as Element);
      }
    }
    if (block) text += "\n";
  }
  visit(body);
  const hits = wordHits(text, query, true);
  if (!hits.length) return null;
  let part = 0;
  const ranges: Range[] = [];
  for (let i = 0; i < hits.length;) {
    const start = hits[i++];
    while (i < hits.length && hits[i] === hits[i - 1] + 1) i++;
    const last = hits[i - 1];
    const range = body.ownerDocument.createRange();
    while (parts[part + 1]?.offset <= start) part++;
    range.setStart(parts[part].node, start - parts[part].offset);
    while (parts[part + 1]?.offset <= last) part++;
    range.setEnd(parts[part].node, last - parts[part].offset + 1);
    ranges.push(range);
  }
  return ranges;
}

export function revealPassage(log: HTMLElement, entry: HTMLElement, query: string, fallback: (center: boolean) => void) {
  const body = entry.querySelector<HTMLElement>(".reply-text, .conv-msg.user");
  const ranges = body && matchPassage(body, query);
  if (!ranges) return fallback(true);
  const span = ranges[0].cloneRange();
  const last = ranges[ranges.length - 1];
  span.setEnd(last.endContainer, last.endOffset);
  const rect = span.getBoundingClientRect();
  if (!rect.height) return fallback(true);

  // Center the passage above the floating box. A taller passage starts at the top.
  const seen = log.clientHeight - (parseFloat(log.ownerDocument.defaultView?.getComputedStyle(log).scrollPaddingBottom ?? "") || 0);
  log.scrollTop += rect.top - log.getBoundingClientRect().top + Math.min(0, (rect.height - seen) / 2);
  if (typeof Highlight === "undefined" || !CSS.highlights) {
    fallback(false);
    return;
  }
  const highlight = new Highlight(...ranges);
  CSS.highlights.set("chat-match", highlight);
  setTimeout(() => {
    if (CSS.highlights.get("chat-match") === highlight) CSS.highlights.delete("chat-match");
  }, 2200);
}
