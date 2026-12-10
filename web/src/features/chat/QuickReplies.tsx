import { useEffect, useRef } from "react";
import { QUICK_PRESS_MS } from "./quickReplyRules";

/**
 * Tap to send, press and hold (or right-click) to put the text in the message box first. Shared by Claude's suggested
 * replies and the saved prompt buttons (SnippetButtons.tsx), so both kinds of button work the same. Returns the
 * pointer and click handlers for one button.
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
 * (or right-click) puts it in the message box to edit first.
 */
export function QuickReplies({ replies, onTap, onEdit }: {
  replies: string[];
  onTap: (text: string) => void;
  onEdit: (text: string) => void;
}) {
  const handlers = useTapOrHold(onTap, onEdit);
  return (
    <div className="quick-row" role="group" aria-label="Suggested replies">
      {replies.map((r, i) => (
        <button key={r} type="button" className={i === 0 ? "quick-reply likely" : "quick-reply"} aria-label={`Send “${r}”`} {...handlers(r)}>
          {r}
        </button>
      ))}
    </div>
  );
}
