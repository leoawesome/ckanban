// Which frame lies at the point (x, y) of this page: `[the frame, x, y, the page's zoom]`, x and y being the point in
// the frame's own page; null: none. A frame this page can look into is looked into, so the one found is either sealed
// or of another site, and may have a process of its own (frame.rs). `X` and `Y` are filled in by frame.rs.
let x = X, y = Y, d = document, found = null;
// The count only guards against a page that never ends.
for (let i = 0; i < 20; i++) {
  let top = d.elementFromPoint(x, y);
  for (let j = 0; j < 100 && top && top.shadowRoot; j++) {
    const inner = top.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === top) break;
    top = inner;
  }
  if (!top || (top.localName !== "iframe" && top.localName !== "frame")) return null;
  // The page inside begins within the border and the padding, and doesn't know that the frame is shown smaller.
  const r = top.getBoundingClientRect(), s = getComputedStyle(top);
  x = (x - r.left) / (r.width / top.offsetWidth || 1) - top.clientLeft - (parseFloat(s.paddingLeft) || 0);
  y = (y - r.top) / (r.height / top.offsetHeight || 1) - top.clientTop - (parseFloat(s.paddingTop) || 0);
  found = [top, x, y, window.visualViewport ? visualViewport.scale : 1];
  let next = null;
  try { next = top.contentDocument; } catch {}
  if (!next) return found;
  d = next;
}
return found;
