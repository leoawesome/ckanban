import { wordHits } from "./chatHits";

// Only visit this message's body. Keep inline Markdown together, but separate adjacent
// blocks so a paragraph ending in a letter doesn't hide the next word start.
function firstMatch(body: HTMLElement, query: string): Range | null {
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
  // The server builds the snippet around the earliest hit of any query word.
  const hits = wordHits(text, query);
  if (!hits.length) return null;
  let last = hits[0];
  for (const hit of hits) {
    if (hit > last + 1) break;
    last = hit;
  }
  const start = parts.findLast(p => p.offset <= hits[0])!;
  const end = parts.findLast(p => p.offset <= last)!;
  const range = body.ownerDocument.createRange();
  range.setStart(start.node, hits[0] - start.offset);
  range.setEnd(end.node, last - end.offset + 1);
  return range;
}

export function revealPassage(log: HTMLElement, entry: HTMLElement, query: string, fallback: (center: boolean) => void) {
  const body = entry.querySelector<HTMLElement>(".reply-text, .conv-msg.user");
  const range = body && firstMatch(body, query);
  const rect = range?.getBoundingClientRect();
  if (!range || !rect?.height) return fallback(true);

  // The middle of what the user sees: the message box may float over the log's bottom.
  const seen = log.clientHeight - (parseFloat(log.ownerDocument.defaultView?.getComputedStyle(log).scrollPaddingBottom ?? "") || 0);
  // A single immediate scroll stays inside the chat and cannot outlast the user's next gesture.
  log.scrollTop += rect.top - log.getBoundingClientRect().top + (rect.height - seen) / 2;
  if (typeof Highlight === "undefined" || !CSS.highlights) {
    fallback(false);
    return;
  }
  const highlight = new Highlight(range);
  CSS.highlights.set("chat-match", highlight);
  setTimeout(() => {
    if (CSS.highlights.get("chat-match") === highlight) CSS.highlights.delete("chat-match");
  }, 2200);
}
