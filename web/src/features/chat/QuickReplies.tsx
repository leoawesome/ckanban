import { useEffect, useRef, useState } from "react";
import { ArrowUpIcon } from "../../components/icons";
import { QUICK_PRESS_MS, secondsLeft } from "./quickReplyRules";
import type { HeldReply } from "./useQuickReply";

/**
 * Reply buttons under Claude's latest message: a tap sends the reply (held a few seconds with Undo), a press and hold
 * (or right-click) puts it in the message box to edit first. The first button is the likely answer.
 */
export function QuickReplies({ replies, held, phone, onTap, onEdit, onUndo }: {
  replies: string[];
  /** The reply waiting to go, when one of these was tapped. */
  held: HeldReply | null;
  phone: boolean;
  onTap: (text: string) => void;
  onEdit: (text: string) => void;
  onUndo: () => void;
}) {
  const press = useRef<ReturnType<typeof setTimeout>>();
  // A press that ended as an edit doesn't also send on release.
  const pressed = useRef(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!held) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [held]);
  useEffect(() => () => clearTimeout(press.current), []);
  // The Undo line sits just above the message box: bring it fully into view.
  const sentRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (held) sentRow.current?.scrollIntoView({ block: "nearest" });
  }, [!!held]);
  const edit = (r: string) => {
    pressed.current = true;
    onEdit(r);
  };
  return (
    <div className="quick-replies">
      <div className="quick-row" role="group" aria-label="Quick replies">
        {replies.map((r, i) => (
          <button key={r} type="button" className={`quick-reply${i === 0 ? " likely" : ""}${held?.text === r ? " picked" : ""}`}
            disabled={!!held} aria-label={`Send “${r}”`}
            onPointerDown={() => {
              pressed.current = false;
              clearTimeout(press.current);
              press.current = setTimeout(() => edit(r), QUICK_PRESS_MS);
            }}
            onPointerUp={() => clearTimeout(press.current)}
            onPointerLeave={() => clearTimeout(press.current)}
            onPointerCancel={() => clearTimeout(press.current)}
            onContextMenu={(e) => {
              e.preventDefault();
              clearTimeout(press.current);
              if (!pressed.current) edit(r);
            }}
            onClick={() => {
              if (pressed.current) {
                pressed.current = false;
                return;
              }
              onTap(r);
            }}>
            <ArrowUpIcon size={14} />
            <span>{r}</span>
          </button>
        ))}
      </div>
      {held ? (
        <div className="quick-sent" role="status" ref={sentRow}>
          <span>Sent “{held.text}”</span>
          <button type="button" className="btn small" onClick={onUndo}>Undo · {secondsLeft(held.until, now)}s</button>
        </div>
      ) : (
        <div className="quick-hint muted">{phone ? "Tap sends. Press and hold to edit it first." : "Click sends. Right-click or hold to edit it first."}</div>
      )}
    </div>
  );
}
