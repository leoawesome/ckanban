/** Grows the textarea with its text (up to `lines` lines, at most 30% of the window), then it scrolls.
 *  The cap is a whole number of lines plus the box's own padding, so no line shows half cut off. */
export function autoGrow(el: HTMLTextAreaElement | null, lines = 8, viewportHeight = window.innerHeight) {
  if (!el) return;
  const cs = getComputedStyle(el);
  const line = parseFloat(cs.lineHeight) || 22;
  const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
  const border = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
  const fit = Math.max(1, Math.min(lines, Math.floor((viewportHeight * 0.3 - pad - border) / line)));
  const max = fit * line + pad;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, max) + border}px`;
  el.style.overflowY = el.scrollHeight > max + 1 ? "auto" : "hidden";
}

/** `autoGrow` for a box between two buttons: text of more than one line gets the whole width (`data-wide`, for the styles),
 *  with the buttons under it. Always measured between the buttons, so the box can't jump back and forth. */
export function autoGrowWide(el: HTMLTextAreaElement | null, wide: boolean, lines?: number, viewportHeight?: number) {
  if (!el) return;
  const top = el.scrollTop;
  delete el.dataset.wide;
  autoGrow(el, lines, viewportHeight);
  const cs = getComputedStyle(el);
  const line = parseFloat(cs.lineHeight) || 22;
  if (wide && el.value && el.scrollHeight > parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + line * 1.5) {
    el.dataset.wide = "";
    autoGrow(el, lines, viewportHeight);
  }
  el.scrollTop = top;
}

/** The height a draft may take 30% of: the floating chat window's when the box sits in one (a short window on a
 *  phone on its side would otherwise grow the draft past it and push Send out), else the screen's. On a phone the
 *  Chat page's is the chat between its header and the bottom bar, and never more than the keyboard leaves. */
export function growRoom(el: HTMLElement | null, phone = false): number {
  const chat = el?.closest<HTMLElement>(phone ? ".ai-chat, .chatp .chat" : ".ai-chat")?.clientHeight || window.innerHeight;
  return phone ? Math.min(chat, window.visualViewport?.height ?? chat) : chat;
}

/** Calls `grow` when that room changes: a keyboard that opens after files were added must not push Send out of view. */
export function onRoomChange(grow: () => void) {
  const views = [window, window.visualViewport];
  for (const v of views) v?.addEventListener("resize", grow);
  return () => { for (const v of views) v?.removeEventListener("resize", grow); };
}
