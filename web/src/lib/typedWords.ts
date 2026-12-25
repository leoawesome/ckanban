/** Fields whose value isn't words. */
const NO_WORDS = ["checkbox", "radio", "button", "submit", "reset", "range", "color", "hidden", "image"];

/** `el` is a field the user types words in. */
export function takesWords(el: Element | null): boolean {
  if (el instanceof HTMLInputElement) return !NO_WORDS.includes(el.type);
  return el instanceof HTMLTextAreaElement || !!(el instanceof Element && el.matches("[contenteditable]:not([contenteditable=false])"));
}

/** `el` is a field with words of the user's in it. `data-saved`: what the board has for a field that always shows it (the open ticket's title). */
export function hasWords(el: Element | null): boolean {
  if (!el || !takesWords(el)) return false;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value !== "" && el.value !== el.dataset.saved;
  return !!el.textContent;
}
