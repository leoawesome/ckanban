// Copy on a Draft card in Claude's reply takes only the quote's text (web/src/lib/draftText.ts), and on a phone one of the
// user's messages at a time shows its actions (web/src/features/chat/shownMessage.ts).
import { expect, test } from "bun:test";
import { draftHtml, draftText, type DraftNode } from "./draftText";
import { nextShown } from "./shownMessage";

const text = (t: string): DraftNode => ({ nodeType: 3, nodeName: "#text", nodeValue: t, childNodes: [] });
const el = (name: string, ...kids: (DraftNode | string)[]): DraftNode =>
  ({ nodeType: 1, nodeName: name, nodeValue: null, childNodes: kids.map((k) => (typeof k === "string" ? text(k) : k)) });

test("a draft keeps its line breaks and paragraphs, without the HTML's own newlines", () => {
  // What marked makes of "> Hi Sam,\n>\n> Thanks for the proposal.\n> The price is too high.\n>\n> Best,\n> Leo"
  const quote = el("BLOCKQUOTE", "\n",
    el("P", "Hi Sam,"), "\n",
    el("P", "Thanks for the proposal.", el("BR"), "The price is too high."), "\n",
    el("P", "Best,", el("BR"), "\nLeo"), "\n");
  expect(draftText(quote)).toBe("Hi Sam,\n\nThanks for the proposal.\nThe price is too high.\n\nBest,\nLeo");
});

test("inline formatting stays as plain text; lists put each item on its own line", () => {
  const quote = el("BLOCKQUOTE",
    el("P", "Please ", el("STRONG", "confirm"), " by ", el("EM", "Friday"), ":"), "\n",
    el("UL", "\n", el("LI", "the date"), "\n", el("LI", "the price"), "\n"), "\n",
    el("OL", el("LI", "one"), el("LI", "two")));
  expect(draftText(quote)).toBe("Please confirm by Friday:\n\n- the date\n- the price\n\n1. one\n2. two");
});

test("code keeps its spacing and the card's buttons aren't copied", () => {
  const quote = el("BLOCKQUOTE", el("P", "Run:"),
    el("DIV", el("PRE", el("CODE", "if x:\n    go()\n")), el("BUTTON", "Copy text")));
  expect(draftText(quote)).toBe("Run:\n\nif x:\n    go()");
});

const link = (href: string, ...kids: (DraftNode | string)[]): DraftNode => ({ ...el("A", ...kids), getAttribute: (n) => (n === "href" ? href : null) });
const GAP = '<p style="margin:0"><br></p>';

test("a draft with bold, a list, a link or code has a formatted copy, one empty line between its blocks", () => {
  const quote = el("BLOCKQUOTE", "\n", el("P", "Hi ", el("STRONG", "Sam"), ",", el("BR"), "\nsee ", link("https://example.com/a?b=1&c=2", "ABC-1"), "."), "\n",
    el("UL", "\n", el("LI", "the date"), "\n", el("LI", "the price", "\n", el("UL", el("LI", "in ", el("CODE", "a<b")))), "\n"), "\n");
  expect(draftHtml(quote)).toBe('<p style="margin:0">Hi <strong>Sam</strong>,<br>see <a href="https://example.com/a?b=1&amp;c=2">ABC-1</a>.</p>' + GAP
    + '<ul style="margin:0"><li>the date</li><li>the price<ul style="margin:0"><li>in <code>a&lt;b</code></li></ul></li></ul>');
  for (const one of [el("P", el("STRONG", "a")), el("UL", el("LI", "a")), el("P", link("http://a.b", "a")), el("P", el("CODE", "a")), el("DIV", el("PRE", "a"))]) {
    expect(draftHtml(el("BLOCKQUOTE", one))).not.toBeNull();
  }
});

test("a draft without any of these has none, so it is copied as plain text only", () => {
  expect(draftHtml(el("BLOCKQUOTE", el("P", "Hi,", el("BR"), "\n", el("EM", "thanks")), el("P", "Leo")))).toBeNull();
  // The board's own links (a file, a ticket) mean nothing elsewhere.
  expect(draftHtml(el("BLOCKQUOTE", el("P", link("#", "report.md"), link("/api/attachments/x.pdf", "x.pdf"), link("javascript:alert(1)", "x"))))).toBeNull();
});

test("the formatted copy leaves out buttons and pictures; headings are bold, paragraphs in an item are lines, code keeps its lines", () => {
  const quote = el("BLOCKQUOTE", el("H2", "Plan"), el("P", el("IMG")), el("OL", el("LI", el("P", "one"), "\n", el("P", "more")), el("LI", el("SPAN", "two"))),
    el("DIV", el("PRE", el("CODE", "if x:\n    go(\"a\")\n")), el("BUTTON", "Copy text")));
  expect(draftHtml(quote)).toBe(['<p style="margin:0"><strong>Plan</strong></p>', '<ol style="margin:0"><li>one<br>more</li><li>two</li></ol>',
    "<pre><code>if x:\n    go(&quot;a&quot;)</code></pre>"].join(GAP));
});

test("one message at a time shows its actions; tapping it again hides them", () => {
  expect(nextShown(null, "a")).toBe("a");
  expect(nextShown("a", "a")).toBeNull();
  expect(nextShown("a", "b")).toBe("b");
});
