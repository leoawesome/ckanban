import { useEffect, useRef, type ReactNode } from "react";
import { QUICK_PRESS_MS } from "./quickReplyRules";

/**
 * Tap to send, press and hold (or right-click) to put the text in the message box first, for Claude's suggested
 * replies. Returns the pointer and click handlers for one button.
 */
export function useTapOrHold(onTap: (text: string) => void, onEdit: (text: string) => void) {
  const press = useRef<ReturnType<typeof setTimeout>>();
  // A press that ended as an edit doesn't also send on release.
  const pressed = useRef(false);
  useEffect(() => () => clearTimeout(press.current), []);
  const edit = (t: string) => {
    pressed.current = true;
    onEdit(t);
  };
  return (t: string) => ({
    onPointerDown: () => {
      pressed.current = false;
      clearTimeout(press.current);
      press.current = setTimeout(() => edit(t), QUICK_PRESS_MS);
    },
    onPointerUp: () => clearTimeout(press.current),
    onPointerLeave: () => clearTimeout(press.current),
    onPointerCancel: () => clearTimeout(press.current),
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      clearTimeout(press.current);
      if (!pressed.current) edit(t);
    },
    onClick: () => {
      if (pressed.current) {
        pressed.current = false;
        return;
      }
      onTap(t);
    },
  });
}

/**
 * Suggested reply chips under Claude's latest message, like other chat apps: a tap sends the reply at once (the chips go
 * away as it shows as the user's message). The first chip, the likely answer, gets a soft highlight. A press and hold
 * (or right-click) puts it in the message box to edit first. `main`: a button before them that is the likely step instead.
 */
export function QuickReplies({ replies, main, disabled, onTap, onEdit }: {
  replies: string[];
  main?: ReactNode;
  disabled?: boolean;
  onTap: (text: string) => void;
  onEdit: (text: string) => void;
}) {
  const handlers = useTapOrHold(onTap, onEdit);
  return (
    <div className="quick-row" role="group" aria-label={main ? "Quick buttons" : "Suggested replies"}>
      {main}
      {replies.map((r, i) => (
        <button key={r} type="button" disabled={disabled} className={i === 0 && !main ? "quick-reply likely" : "quick-reply"} aria-label={`Send “${r}”`} {...handlers(r)}>
          {r}
        </button>
      ))}
    </div>
  );
}
