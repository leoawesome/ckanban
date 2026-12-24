// The body of `browser_click`'s page script, after page-lib.js and `const el = ...`. Answers the point to click and,
// when the click won't reach `el`, what gets it instead (`got`: words from the page, cleaned in mod.rs; null: nothing).
el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
const r = el.getBoundingClientRect();
const x = r.left + r.width / 2, y = r.top + r.height / 2;
// What is on top there, also inside open components (the count only guards against a page that never ends).
let top = document.elementFromPoint(x, y);
for (let i = 0; i < 100 && top && top.shadowRoot; i++) {
  const inner = top.shadowRoot.elementFromPoint(x, y);
  if (!inner || inner === top) break;
  top = inner;
}
if (!top) return { x, y, miss: true, got: null };
// Parents across the borders of components: the slot an element is shown in, else its parent, else the component.
const up = (n) => n.assignedSlot || n.parentNode || n.host || null;
const within = (n, box) => { for (; n; n = up(n)) if (n === box) return true; return false; };
const ROLES = ["button", "link", "checkbox", "radio", "switch", "textbox", "searchbox", "combobox", "spinbutton", "slider", "tab", "option", "treeitem", "menuitem", "menuitemcheckbox", "menuitemradio"];
const control = (n) => ["a", "button", "input", "select", "textarea", "summary"].includes(n.localName) || ROLES.includes((n.getAttribute("role") || "").trim().toLowerCase());
// Its own label passes the click on, unless a link or button inside the label got it.
const byLabel = () => {
  const own = [...(el.labels || [])];
  for (let n = top; n; n = up(n)) { if (own.includes(n)) return true; if (n.nodeType === 1 && control(n)) return false; }
  return false;
};
const around = () => !(control(el) || (el.isContentEditable && !top.isContentEditable)) && within(el, top);
if (within(top, el) || around() || byLabel()) return { x, y, miss: false };
// A little of its text, without reading a whole page.
let text = "";
if (top !== document.body && top !== document.documentElement) {
  const w = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
  for (let i = 0; i < 200 && text.length < 400 && w.nextNode(); i++) {
    const p = w.currentNode.parentElement;
    if (p && !["script", "style", "noscript"].includes(p.localName)) text += w.currentNode.data.slice(0, 400);
  }
}
const at = (k) => (top.getAttribute(k) || "").slice(0, 400);
return { x, y, miss: true, got: { tag: top.localName.slice(0, 400), id: at("id"), cls: at("class"), text } };
