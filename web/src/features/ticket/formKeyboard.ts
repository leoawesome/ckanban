/** Whether a questions form that arrives may take the keyboard: not while the user types, nor out of another window. */
import { hasWords, takesWords } from "../../lib/typedWords";
import { TYPED_MS } from "../recap/recap";

/** When a field was last entered or typed in. Enter (it sends) and Escape end the typing. */
let typedAt = -Infinity;
if (typeof window !== "undefined") {
  /** What had the keyboard when the whole page lost it: coming back enters that field again without the user doing so. */
  let left: Element | null = null;
  window.addEventListener("blur", () => { left = document.activeElement; });
  window.addEventListener("focusin", (e) => {
    if (takesWords(e.target as Element) && e.target !== left) typedAt = Date.now();
    left = null;
  }, true);
  window.addEventListener("keydown", (e) => {
    if (!takesWords(e.target as Element)) return;
    typedAt = (e.key === "Enter" && !e.shiftKey && !e.isComposing) || e.key === "Escape" ? -Infinity : Date.now();
  }, true);
}

/** Windows, menus and panels that can lie above or beside the ticket. */
const WINDOWS = ".overlay, .side-panels, [role=dialog], [role=menu], [role=listbox]";

/**
 * The keyboard is in use elsewhere: in a field with words or one entered or typed in a moment ago, or in a window the
 * form isn't in. An empty field left alone (the message box after a send) doesn't count, so 1-9 answer at once.
 */
export function keyboardTaken(form: Element): boolean {
  const at = document.activeElement;
  if (at && form.contains(at)) return false;
  const over = at?.closest(WINDOWS);
  if (over && !over.contains(form)) return true;
  // Such a window can have lost the keyboard to the page: the form behind it stays quiet all the same.
  if ([...document.querySelectorAll(".overlay")].some((w) => !w.contains(form))) return true;
  return takesWords(at) && (hasWords(at) || Date.now() - typedAt < TYPED_MS);
}
