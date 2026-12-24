/**
 * Safari sends the Enter (or Esc) that ends a Chinese or Japanese word after the word is done, with key code 229: it
 * belongs to the typing, never to a shortcut or a list. Only Apple's browsers: elsewhere the event says `isComposing`,
 * and some Android keyboards send 229 for ordinary keys. Call it before the page adds its own key listeners.
 */
export function quietWordKeys(vendor = navigator.vendor): () => void {
  if (!vendor?.startsWith("Apple")) return () => {};
  const onKey = (e: KeyboardEvent) => {
    if (e.keyCode === 229 && !e.isComposing && (e.key === "Enter" || e.key === "Escape")) e.stopImmediatePropagation();
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
