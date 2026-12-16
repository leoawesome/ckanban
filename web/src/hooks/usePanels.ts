import { useEffect, useState } from "react";
import {
  closePanel, loadPanels, NO_PANELS, openPanel, panelsKey, savedPanels, togglePanel, type PanelId, type PanelsState,
} from "../app/panelState";

const browser = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
  remove: (k: string) => {
    try {
      localStorage.removeItem(k);
    } catch {}
  },
};

/**
 * The floating panel's state for the board shown (panelState.ts): which one panel shows, and its width, which is saved
 * per board in this browser. The panel starts closed.
 */
export function usePanels(slug: string | null) {
  const [state, setState] = useState<{ slug: string | null; s: PanelsState }>(() => ({ slug, s: slug ? loadPanels(browser, slug) : NO_PANELS }));
  // Another board: its own width, closed (read during render, so the old board's panel never flashes on the new one).
  const s = state.slug === slug ? state.s : slug ? loadPanels(browser, slug) : NO_PANELS;
  if (state.slug !== slug) setState({ slug, s });
  useEffect(() => {
    if (state.slug) browser.set(panelsKey(state.slug), savedPanels(state.s));
  }, [state.slug, state.s.width]);
  const update = (f: (s: PanelsState) => PanelsState) => setState((cur) => ({ slug: cur.slug, s: f(cur.s) }));
  return {
    state: s,
    open: (id: PanelId) => update((x) => openPanel(x, id)),
    close: () => update(closePanel),
    toggle: (id: PanelId) => update((x) => togglePanel(x, id)),
    setWidth: (width: number | null) => update((x) => ({ ...x, width })),
  };
}

export type Panels = ReturnType<typeof usePanels>;

/** The window's width, kept current. */
export function useWindowWidth(): number {
  const [w, setW] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return w;
}
