import { createContext, useContext, useLayoutEffect, useRef, type MutableRefObject } from "react";

export interface SetupVisit {
  dirty: MutableRefObject<boolean | null>;
  busy: boolean;
}

export const SetupNavigation = createContext<MutableRefObject<SetupVisit | null> | null>(null);

/** A new visit to the same board gets its own identity. Old writes can finish without touching its form. */
export function useSetupVisit(busy: boolean) {
  const active = useContext(SetupNavigation);
  const dirty = useRef<boolean | null>(null);
  const visit = useRef({ dirty, busy });
  const mounted = useRef(false);
  useLayoutEffect(() => { visit.current.busy = busy; }, [busy]);
  useLayoutEffect(() => {
    mounted.current = true;
    if (active) active.current = visit.current;
    return () => {
      mounted.current = false;
      if (active?.current === visit.current) active.current = null;
    };
  }, [active]);
  return { dirtyRef: dirty, current: () => mounted.current && (!active || active.current === visit.current) };
}
