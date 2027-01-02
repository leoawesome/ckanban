import type { RefObject } from "react";
import { PHONE_QUERY } from "./usePhone";

/** A popover loses its anchor on resize. A sheet can stay through keyboard resizes. */
export function dismissOnMove(menu: RefObject<HTMLElement | null>, close: () => void) {
  const phone = window.matchMedia(PHONE_QUERY);
  const sheet = phone.matches;
  const resize = () => {
    if (!sheet || !phone.matches) close();
  };
  const scroll = (event: Event) => {
    if (!(event.target instanceof Node && menu.current?.contains(event.target))) close();
  };
  window.addEventListener("resize", resize);
  document.addEventListener("scroll", scroll, true);
  return () => {
    window.removeEventListener("resize", resize);
    document.removeEventListener("scroll", scroll, true);
  };
}
