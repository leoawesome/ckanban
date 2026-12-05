import { useEffect, useState, useSyncExternalStore } from "react";
import { setServerConfirm, type ServerConfirm } from "../../lib/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { questionLine, startBox } from "./startConfirm";

/**
 * Answers the daemon's "Start anyway?" questions: a run and a huddle about to work the same ticket at once (every start
 * path: proposal card, ⌘⇧Enter, Start work, drag to In Progress). A quiet huddle offers "Close huddle & start"; a
 * working one keeps "Not now" as the main button. Mounted once; request.ts resends with the answer, Not now changes nothing.
 */
export function ParallelConfirm() {
  const [line] = useState(() => questionLine<ServerConfirm>());
  const current = useSyncExternalStore(line.subscribe, line.current);
  useEffect(() => {
    setServerConfirm(line.ask);
    return () => { setServerConfirm(null); line.clear(); };
  }, [line]);
  if (!current) return null;
  const box = startBox(current.q);
  const confirmButton = box.primary.answer === null ? box.secondary : box.primary;
  return (
    <ConfirmDialog key={current.id} className="start-box"
      title={box.title} tone="primary" confirmLabel={confirmButton.label}
      cancelLabel="Not now" cancelPrimary={box.primary.answer === null}
      onConfirm={() => line.answer(confirmButton.answer)} onCancel={() => line.answer(null)}>
      <p>{box.text}</p>
      {box.note && <p className="muted small">{box.note}</p>}
    </ConfirmDialog>
  );
}
