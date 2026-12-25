import { useEffect, useId, useRef, useState } from "react";
import { useLayer } from "../../lib/layers";
import type { WebQuestion } from "./webTalk";

const WORDS = {
  confirm: { title: "The page asks", no: "Cancel", yes: "OK" },
  alert: { title: "The page says", no: null, yes: "OK" },
  prompt: { title: "The page asks", no: "Cancel", yes: "OK" },
  leave: { title: "Leave this page?", no: "Stay", yes: "Leave" },
  window: { title: "Open a new window?", no: "Don't open", yes: "Open" },
} as const;

/**
 * A question of the page, over the page only: the window's own buttons stay usable. Nothing but its buttons answers it:
 * Escape, a click beside it and Return in the middle of typing do nothing.
 */
export function QuestionBox({ q, onAnswer }: { q: WebQuestion; onAnswer: (ok: boolean, text?: string) => void }) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [text, setText] = useState(q.value);
  const w = WORDS[q.kind];
  useLayer(() => {});
  // The box itself, not a button: a key pressed while the user was typing must not answer.
  useEffect(() => { box.current?.focus({ preventScroll: true }); }, []);
  const said = q.text || (q.kind === "leave" ? "What you typed there may be lost." : q.kind === "window" ? "The page wants to open another window." : "");
  return (
    <div className="wv-ask">
      <div ref={box} className="modal confirm" role="alertdialog" aria-labelledby={`${id}t`} aria-describedby={`${id}d`} tabIndex={-1}>
        <div className="confirm-body">
          <h3 id={`${id}t`}>{w.title}</h3>
          <p className="wv-said" id={`${id}d`}>{said}</p>
          {q.kind === "prompt" && <label className="wv-answer">Your answer<input value={text} autoComplete="off" onChange={(e) => setText(e.target.value)} /></label>}
        </div>
        <div className="form-actions confirm-actions">
          {w.no && <button type="button" className="btn" onClick={() => onAnswer(false)}>{w.no}</button>}
          <button type="button" className="btn primary" onClick={() => onAnswer(true, q.kind === "prompt" ? text : undefined)}>{w.yes}</button>
        </div>
      </div>
    </div>
  );
}
