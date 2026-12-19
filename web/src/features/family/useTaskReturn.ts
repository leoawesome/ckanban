import { useLayoutEffect, useRef, useState } from "react";
import { parseHash } from "../../app/hash";

type Folds = Record<string, boolean>;
type TaskReturn = {
  slug: string;
  parent: string;
  row: string;
  group?: string;
  offset: number;
  open: Folds;
  planOpen: Folds;
  done: boolean;
  shown: number;
};

function onParent(slug: string, parent: string) {
  const route = parseHash();
  return route.slug === slug && route.ticket === parent;
}

// Each history entry holds just one position and a bounded set of explicit fold choices.
const choices = (folds: Folds) => Object.fromEntries(Object.entries(folds).slice(-100));

export function useTaskReturn(slug: string, parent: string, ready: boolean) {
  const section = useRef<HTMLElement>(null);
  const [saved] = useState(() => {
    const value: TaskReturn | undefined = history.state?.ckTasks;
    return value?.slug === slug && value.parent === parent && onParent(slug, parent) ? value : null;
  });
  const pending = useRef(saved);
  const offset = (button: HTMLElement) =>
    button.getBoundingClientRect().top - section.current!.parentElement!.getBoundingClientRect().top;

  useLayoutEffect(() => {
    const target = pending.current;
    const panel = section.current?.parentElement;
    if (!target || !panel) return;
    const cancel = () => { pending.current = null; };
    if (!ready) {
      const events = ["pointerdown", "wheel", "touchstart", "keydown", "scroll"];
      for (const event of events) panel.addEventListener(event, cancel);
      return () => {
        for (const event of events) panel.removeEventListener(event, cancel);
      };
    }
    cancel();
    const find = (id: string) => panel.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(id)}"] .ft-open`);
    const button = find(target.row) || (target.group && find(target.group))
      || (target.done && panel.querySelector<HTMLElement>(".ft-done-fold")) || panel.querySelector<HTMLElement>(".ft-open");
    if (!button) return;
    panel.scrollTop += offset(button) - Math.max(0, Math.min(target.offset, panel.clientHeight - button.offsetHeight));
    button.focus({ preventScroll: true });
  }, [ready]);

  function remember(position: Omit<TaskReturn, "slug" | "parent">) {
    if (!onParent(slug, parent)) return;
    const ckTasks = { ...position, slug, parent, open: choices(position.open), planOpen: choices(position.planOpen) };
    history.replaceState({ ...history.state, ckTasks }, "");
  }
  return { section, saved, offset, remember };
}
