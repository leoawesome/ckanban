/** Words picked in an answer, as quote lines for the message box (AskAbout.tsx draws the button). */

/** Fewer letters than this is a slip of the mouse, not a question. */
export const MIN_LETTERS = 3;

/** An answer's own words, in the ticket chat, the floating chats and a visitor's answer. Not one still being written: its text is replaced as it grows. */
const ANSWER = ".reply-text:not(.writing), .guest-bubble > .md";
/** Words that are never the answer's own: a draft's head, a code box's Copy button, a diagram. */
const LEFT_OUT = ".draft-head, .code-copy, .diagram";
/** A drafted message or a code box: words picked inside one count, words that run into or out of it don't. */
const BOX = ".draft-card, .code-block";

/** In a file open beside or over the chat (files/FileViewer.tsx), its own text. */
const FILE = ".output-body > .md, .output-body > pre, .output-body > .csv-table";

/** Browser selections turn every table into tabs. Preserve the file's delimiters and quoting,
 * but never pull hidden rows, columns or the rest of a shortened cell into a message. */
function tableQuote(range: Range, table: HTMLTableElement) {
  const start = range.startContainer.parentElement!.closest("th,td") as HTMLTableCellElement;
  const end = range.endContainer.parentElement!.closest("th,td") as HTMLTableCellElement;
  const lines: string[] = [];
  const first = (start.parentElement as HTMLTableRowElement).rowIndex;
  const last = (end.parentElement as HTMLTableRowElement).rowIndex;
  for (let i = first; i <= last; i++) {
    const row = table.rows[i];
    const cells: string[] = [];
    for (const cell of row.cells) {
      if (row === start.parentElement && cell.cellIndex < start.cellIndex) continue;
      if (row === end.parentElement && cell.cellIndex > end.cellIndex) break;
      const value = cell.textContent ?? "";
      const from = cell === start ? range.startOffset : 0;
      const to = cell === end ? range.endOffset : value.length;
      const part = value.slice(from, to);
      cells.push(cell.hasAttribute("data-quoted")
        ? (from === 0 ? '"' : '') + part.replaceAll('"', '""') + (to === value.length ? '"' : '')
        : part);
    }
    lines.push(cells.join(table.dataset.separator));
  }
  return lines.join("\n");
}

/** "> " in front of every line, with single empty lines kept as ">" so it stays one quote. */
export function quoteOf(text: string, preserveTabs = false): string {
  return text
    .replace(/\u00a0/g, " ")
    .replace(/\t+/g, preserveTabs ? "$&" : " | ") // table cells
    .split(/\r?\n/)
    .map((l) => l.trim())
    .join("\n")
    .trim()
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((l) => (l ? `> ${l}` : ">"))
    .join("\n");
}

/** The draft with the words quoted under it and an empty line to type on: right under a quote, typed words would join it.
 *  `from`: the file they stand in, named in the quote's first line. */
export function addQuote(draft: string, text: string, from?: string): string {
  const gap = !draft.trim() ? "" : draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  return `${draft.trim() ? draft : ""}${gap}${quoteOf(from ? `From ${from}:\n${text}` : text, !!from && /\.[ct]sv$/i.test(from))}\n\n`;
}

/**
 * The words selected in one of `log`'s answers and where they stand on screen, or null when there is nothing to ask
 * about. Looks at the text that is really selected: a triple click also touches the start of the next message, which
 * doesn't count. `inFile`: `log` is the body of an open file. Only reads the selection. Stops at the first text outside the answer, so "select all" in a long chat costs nothing.
 */
export function pickedIn(log: HTMLElement, sel: Selection | null, inFile = false): { text: string; range: Range; backward: boolean } | null {
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!log.contains(range.startContainer) && !log.contains(range.endContainer)) return null;
  const top = range.commonAncestorContainer;
  const texts: Text[] = [];
  let answer: Element | null = null;
  let box: Element | null | undefined;
  const take = (n: Text) => {
    const from = n === range.startContainer ? range.startOffset : 0;
    const to = n === range.endContainer ? range.endOffset : n.length;
    if (!n.data.slice(from, to).trim()) return true;
    const at = n.parentElement;
    const mine = at?.closest(inFile ? FILE : ANSWER);
    if (!mine || !log.contains(mine) || at!.closest(LEFT_OUT) || (answer && mine !== answer)) return false;
    const inBox = at!.closest(BOX);
    if (box !== undefined && inBox !== box) return false;
    box = inBox;
    answer = mine;
    texts.push(n);
    return true;
  };
  if (top.nodeType === Node.TEXT_NODE) take(top as Text);
  else {
    const walker = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
    // From the first text at or after the selection's start, not from the top of the chat.
    walker.currentNode = range.startContainer.childNodes[range.startOffset] ?? range.startContainer;
    let n = walker.currentNode.nodeType === Node.TEXT_NODE ? walker.currentNode : walker.nextNode();
    for (; n; n = walker.nextNode()) {
      const where = range.comparePoint(n, n === range.startContainer ? range.startOffset : 0);
      if (where > 0) break;
      if (where < 0) continue; // an end-of-element start: the walk begins just before it
      if (!take(n as Text)) return null;
    }
  }
  if (!texts.length) return null;
  const text = sel.toString().trim();
  if ((text.match(/[\p{L}\p{N}]/gu) ?? []).length < MIN_LETTERS) return null;
  const words = document.createRange();
  const first = texts[0], last = texts[texts.length - 1];
  words.setStart(first, first === range.startContainer ? range.startOffset : 0);
  words.setEnd(last, last === range.endContainer ? range.endOffset : last.length);
  const table = inFile && first.parentElement?.closest<HTMLTableElement>(".csv-table");
  return { text: table ? tableQuote(words, table) : text, range: words, backward: sel.focusNode === range.startContainer && sel.focusOffset === range.startOffset };
}
