import { type RefObject, useLayoutEffect } from "react";

/**
 * When a bar appears under a scrolling pane (an unsaved-changes footer), the pane shrinks and can hide the field you are
 * typing in, most of all on a short landscape phone. Scroll the focused element back into view when `shown` turns true.
 */
export function useKeepFocusVisible(pane: RefObject<HTMLElement | null>, shown: boolean) {
  useLayoutEffect(() => {
    if (!shown) return;
    const el = document.activeElement;
    if (el instanceof HTMLElement && pane.current?.contains(el)) el.scrollIntoView?.({ block: "nearest" });
  }, [shown, pane]);
}
