export function nextLook(age: number, active: boolean, retryAt: number) {
  return Math.max(retryAt - age, active || age < 5000 ? 1000 : 0);
}

export const holdsNotice = (age: number, visible: boolean) => visible || age < 60_000;

type Box = Pick<DOMRect, "top" | "bottom" | "left" | "right">;
export function near(card: Box, control: Box) {
  return control.left < card.right + 8 && control.right > card.left - 8 &&
    control.top < card.bottom + 8 && control.bottom > card.top - 8;
}

export function chatPlace(left: number, width: number, listBottom: number, height: number) {
  if (width < 200) return null;
  return { left: left + 12, width: Math.min(320, width - 24), bottom: height - listBottom + 12 };
}

/** Check the actual wrapped height before painting. In Chat only the teammates' column can intersect. */
export function fits(card: HTMLElement, phone: boolean, list: HTMLElement | null) {
  if (getComputedStyle(card).display === "none") return false;
  if (phone) {
    const nav = document.querySelector(".phone-nav")?.getBoundingClientRect();
    card.style.bottom = nav?.height ? `calc(${window.innerHeight - nav.top}px + var(--sp-3))` : "";
    return true;
  }
  if (list) {
    const mates = list.closest(".chatp-mates")!;
    const r = mates.getBoundingClientRect();
    const pos = chatPlace(r.left, r.width, list.getBoundingClientRect().bottom, window.innerHeight);
    if (!pos || getComputedStyle(mates).visibility === "hidden") return false;
    card.style.left = pos.left + "px";
    card.style.width = pos.width + "px";
    card.style.bottom = pos.bottom + "px";
    const top = card.getBoundingClientRect().top;
    const end = list.lastElementChild?.getBoundingClientRect().bottom ?? list.getBoundingClientRect().top;
    return list.scrollHeight <= list.clientHeight && end <= top - 8;
  }
  const box = card.getBoundingClientRect();
  // Board columns virtualize their rows. Only inspect mounted controls, never the ticket data.
  for (const el of document.querySelectorAll("button, a[href], input, textarea, select")) {
    if (card.contains(el) || el.closest(".rail, .ai-stack")) continue;
    const r = el.getBoundingClientRect();
    if (r.width && r.height && near(box, r) && getComputedStyle(el).visibility === "visible" &&
      (el.checkVisibility?.({ opacityProperty: true }) ?? true)) return false;
  }
  return true;
}
