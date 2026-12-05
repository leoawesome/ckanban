import { useEffect, useRef } from "react";
import { QUICK_PRESS_MS } from "./quickReplyRules";

/**
 * Suggested reply chips under Claude's latest message, like other chat apps: a tap sends the reply at once (the chips go
 * away as it shows as the user's message). The first chip, the likely answer, gets a soft highlight. A press and hold
 * (or right-click) puts it in the message box to edit first.
 */
export function QuickReplies({ replies, onTap, onEdit }: {
  replies: string[];
  onTap: (text: string) => void;
  onEdit: (text: string) => void;
}) {
  const press = useRef<ReturnType<typeof setTimeout>>();
  // A press that ended as an edit doesn't also send on release.
  const pressed = useRef(false);
  useEffect(() => () => clearTimeout(press.current), []);
  const edit = (r: string) => {
    pressed.current = true;
    onEdit(r);
  };
  return (
    <div className="quick-row" role="group" aria-label="Suggested replies">
      {replies.map((r, i) => (
        <button key={r} type="button" className={i === 0 ? "quick-reply likely" : "quick-reply"} aria-label={`Send “${r}”`}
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
          {r}
        </button>
      ))}
    </div>
  );
}
