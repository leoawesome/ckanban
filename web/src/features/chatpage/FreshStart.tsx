// `/clear`: what the chat says once the user started it afresh, the Undo over the message box, and the choice a `/` offers.
import { useId, useState, type KeyboardEvent } from "react";
import { ClockIcon } from "../../components/icons";
import { comboAria } from "../../components/SlashPicker";
import { toast } from "../../components/toast";
import { api, type ChatFresh, type PageChat } from "../../lib/api";
import { useLayer } from "../../lib/layers";
import { dividerLabel } from "../chat/chatTurns";
import { MateFace } from "./TicketRows";

export const COMMAND = "/clear";
/** "/", "/c" ... "/clear". */
const TYPED = /^\/(c(l(e(ar?)?)?)?)?$/;

/** Today only the time. */
const when = (at: string) => dividerLabel(at).replace(/^Today /, "");

/** The newest line can show what stands above it. */
export interface LineUse { id: string; label: string; earlier: boolean; onEarlier: (on: boolean) => void }

/** Where the user started afresh. Every one keeps its line; the words and the button stand at the newest. */
export function FreshLine({ e, use }: { e: ChatFresh; use?: LineUse }) {
  const newest = use?.id === e.id;
  return (
    <div className="chatp-line-fresh" data-entry={e.uuid}>
      <div className="chatp-rule"><time dateTime={e.at}>Fresh start · {when(e.at)}</time></div>
      {newest && <>
        <p>{use.label} starts anew. It still has its instructions, what you told it to keep, and its open tickets.</p>
        <button type="button" className="link-btn" aria-expanded={use.earlier} onClick={() => use.onEarlier(!use.earlier)}>{use.earlier ? "Hide" : "Show"} earlier messages</button>
      </>}
    </div>
  );
}

/** One that waits for the reply before it. */
export const FreshWaits = ({ waitsFor = "comes after this reply" }: { waitsFor?: string }) => (
  <div className="chatp-line-fresh"><div className="chatp-rule"><ClockIcon size={12} aria-hidden />Fresh start · {waitsFor}</div></div>
);

/** Nothing was said since the line. */
export const WhatsNext = ({ bot }: { bot: string }) => <div className="chatp-empty chatp-hello"><MateFace who={bot} size={56} /><b>What's next?</b></div>;

/** Over the message box until the next message. */
export function UndoFresh({ bot, id, onDone }: { bot: string; id: string; onDone: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const undo = () => {
    setBusy(true);
    api.undoFreshPageChat(bot, id).catch((e: Error) => { toast(e.message, { tone: "error" }); }).then(onDone).finally(() => setBusy(false));
  };
  return <div className="chatp-undo"><div><span role="status">Fresh start</span><button type="button" disabled={busy} onClick={undo}>Undo</button></div></div>;
}

/** The one command of this box. Enter, a click and Send run it at once: there is Undo. Esc closes it for this `/`. */
export function useClearPicker(draft: string, run: () => void) {
  const id = useId();
  const [shut, setShut] = useState(false);
  const typed = TYPED.test(draft);
  if (shut && !typed) setShut(false);
  const open = typed && !shut;
  useLayer(() => setShut(true), { active: open });
  return {
    open,
    aria: open ? comboAria(id, `${id}-clear`) : null,
    onKeyDown: (e: KeyboardEvent) => {
      if (!open || e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing) return false;
      e.preventDefault();
      run();
      return true;
    },
    list: (label: PageChat["label"]) => open && (
      <div className="chatp-pick" id={id} role="listbox" aria-label="Commands" onMouseDown={(e) => e.preventDefault()}>
        <div role="option" id={`${id}-clear`} aria-selected onClick={run}><b>{COMMAND}</b><small>Start fresh. Older messages stay, and {label} can still look them up.</small></div>
      </div>
    ),
  };
}
