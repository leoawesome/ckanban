import { useLayoutEffect, useRef } from "react";

/**
 * A list whose lit row is kept by its place: when the rows change places, the same row stays lit. `show` scrolls to it,
 * only when another row is lit: a list whose rows are dragged stays where the hand put it. Keys that differ for each
 * search start afresh with it.
 */
export function useKeptActive(keys: string[], active: number, setActive: (i: number) => void, show: (i: number) => void) {
  const last = useRef<{ lit?: string; all?: string }>({});
  const all = keys.join("\n");
  useLayoutEffect(() => {
    const { lit, all: before } = last.current;
    const i = lit !== undefined && all !== before ? keys.indexOf(lit) : -1;
    last.current = { lit: i < 0 ? keys[active] : lit, all };
    if (i >= 0 && i !== active) setActive(i);
    else if (keys[active] !== lit) show(active);
  }, [all, active]);
}
