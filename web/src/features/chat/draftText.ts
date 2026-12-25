/**
 * The text of a quoted draft in Claude's reply (a blockquote), for its Copy button: plain text as it reads, with its
 * line breaks and paragraphs kept and list items on their own lines. Works on any DOM-like tree (tests use plain objects).
 */
export interface DraftNode {
  nodeType: number;
  nodeName: string;
  nodeValue: string | null;
  childNodes: ArrayLike<DraftNode>;
  /** Only elements have it. */
  getAttribute?(name: string): string | null;
}

const PARAGRAPH = new Set(["P", "DIV", "UL", "OL", "PRE", "BLOCKQUOTE", "TABLE", "H1", "H2", "H3", "H4", "H5", "H6", "HR"]);
const LINE = new Set(["LI", "TR"]);

export function draftText(root: DraftNode): string {
  let out = "";
  const walk = (n: DraftNode, inPre: boolean, listIndex?: number, ordered?: boolean) => {
    if (n.nodeType === 3) {
      // Outside code a newline in the HTML source is just a space, as on screen, and a line starts with no space.
      const t = inPre ? n.nodeValue ?? "" : (n.nodeValue ?? "").replace(/\s*\n\s*/g, " ");
      out += !inPre && (!out || out.endsWith("\n")) ? t.trimStart() : t;
      return;
    }
    if (n.nodeType !== 1) return;
    const name = n.nodeName.toUpperCase();
    if (name === "BR") return void (out += "\n");
    if (name === "BUTTON") return;
    const para = PARAGRAPH.has(name);
    if (para) out += "\n\n";
    if (LINE.has(name)) out += `\n${name === "LI" ? (ordered ? `${listIndex}. ` : "- ") : ""}`;
    let li = 0;
    for (const c of Array.from(n.childNodes)) {
      const isLi = c.nodeType === 1 && c.nodeName.toUpperCase() === "LI";
      if (isLi) li++;
      walk(c, inPre || name === "PRE", isLi ? li : undefined, name === "OL" ? true : name === "UL" ? false : undefined);
    }
    if (para) out += "\n\n";
  };
  for (const c of Array.from(root.childNodes)) walk(c, false);
  return out
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\s+$/g, "");
}

const INLINE: Record<string, string> = { STRONG: "strong", B: "strong", EM: "em", I: "em", DEL: "del", S: "del", CODE: "code" };
/** What makes a draft worth copying with its formatting. */
const RICH = new Set(["strong", "code"]);
/** The card's own buttons, and what a message field can't take. */
const DROPPED = new Set(["BUTTON", "IMG", "SVG", "INPUT", "STYLE", "SCRIPT"]);
const escape = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Editors that ignore a paragraph's margin (Slack's kind) join two paragraphs without an empty one between them; the
 *  others get no margin, so the gap is one line in both. */
const FLAT = ' style="margin:0"';
const GAP = `<p${FLAT}><br></p>`;

/**
 * The same draft as HTML for a field that takes formatting (Slack, email, a document): bold, lists, links and code, built
 * from known tags only. Links that aren't a web address (the board's file and ticket links) become their words.
 * null: the draft has no bold, list, link or code, so its plain text is all there is to copy.
 */
export function draftHtml(root: DraftNode): string | null {
  let rich = false;
  const kids = (n: DraftNode) => Array.from(n.childNodes);
  const nameOf = (n: DraftNode) => (n.nodeType === 1 ? n.nodeName.toUpperCase() : "");
  const raw = (n: DraftNode): string => (n.nodeType === 3 ? n.nodeValue ?? "" : DROPPED.has(nameOf(n)) ? "" : kids(n).map(raw).join(""));
  const inline = (n: DraftNode): string => {
    if (n.nodeType === 3) return escape((n.nodeValue ?? "").replace(/\s*\n\s*/g, " "));
    const name = nameOf(n);
    if (!name || DROPPED.has(name)) return "";
    if (name === "BR") return "<br>";
    const inner = kids(n).map(inline).join("");
    const href = name === "A" ? n.getAttribute?.("href") ?? "" : "";
    const tag = /^https?:\/\//i.test(href) ? "a" : INLINE[name];
    if (!tag || !inner.trim()) return inner;
    if (tag === "a" || RICH.has(tag)) rich = true;
    return tag === "a" ? `<a href="${escape(href)}">${inner}</a>` : `<${tag}>${inner}</${tag}>`;
  };
  const line = (html: string) => html.replace(/<br>\s+/g, "<br>").trim();
  /** A list item or table cell: its paragraphs become lines, as a paragraph inside an item is a second gap in most editors. */
  const item = (n: DraftNode): string => {
    let out = "";
    let words = "";
    let afterLine = false;
    const flush = () => {
      if (line(words)) out += (afterLine ? "<br>" : "") + line(words);
      afterLine ||= !!line(words);
      words = "";
    };
    const walk = (c: DraftNode) => {
      const html = block(c);
      if (html === undefined && !PARAGRAPH.has(nameOf(c))) return void (words += inline(c));
      flush();
      if (html !== undefined) {
        out += html;
        afterLine = false;
        return;
      }
      if (nameOf(c) === "DIV") kids(c).forEach(walk);
      else words = inline(c);
      flush();
    };
    kids(n).forEach(walk);
    flush();
    return out;
  };
  /** A block's HTML; undefined for words and for a box around other blocks. */
  function block(n: DraftNode): string | undefined {
    const name = nameOf(n);
    if (name === "UL" || name === "OL") {
      rich = true;
      const start = name === "OL" ? Number(n.getAttribute?.("start") ?? 1) : 1;
      const items = kids(n).filter((c) => nameOf(c) === "LI").map((c) => `<li>${item(c)}</li>`).join("");
      return name === "UL" ? `<ul${FLAT}>${items}</ul>` : `<ol${start > 1 ? ` start="${start}"` : ""}${FLAT}>${items}</ol>`;
    }
    if (name === "PRE") {
      rich = true;
      return `<pre><code>${escape(raw(n).replace(/\n$/, ""))}</code></pre>`;
    }
    if (name === "BLOCKQUOTE") return `<blockquote>${blocks(n)}</blockquote>`;
    if (name === "HR") return "<hr>";
    if (name === "TABLE") {
      const rows = (t: DraftNode): string => kids(t).map((c) => (nameOf(c) !== "TR" ? rows(c)
        : `<tr>${kids(c).filter((d) => /^T[HD]$/.test(nameOf(d))).map((d) => `<td>${item(d)}</td>`).join("")}</tr>`)).join("");
      return `<table>${rows(n)}</table>`;
    }
    return undefined;
  }
  function blocks(n: DraftNode): string {
    const out: string[] = [];
    let words = "";
    const flush = () => {
      if (line(words)) out.push(`<p${FLAT}>${line(words)}</p>`);
      words = "";
    };
    for (const c of kids(n)) {
      const name = nameOf(c);
      const html = block(c);
      if (html === undefined && !PARAGRAPH.has(name)) {
        words += inline(c);
        continue;
      }
      flush();
      if (html !== undefined) out.push(html);
      else if (name === "DIV") out.push(...[blocks(c)].filter(Boolean));
      else {
        // A message field has no headings: they are bold there, as people write them.
        const inner = line(inline(c));
        if (inner) out.push(name === "P" ? `<p${FLAT}>${inner}</p>` : `<p${FLAT}><strong>${inner}</strong></p>`);
      }
    }
    flush();
    return out.join(GAP);
  }
  const html = blocks(root);
  return rich ? html : null;
}
