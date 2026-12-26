import { ChipPopover } from "../board/ChipPopover";

/**
 * "Restart waiting · 3 running", said once: in the top bar on a computer (on the Chat page above its bottom row), in a strip under it on a phone. A click opens
 * what that means (a popover, or a bottom sheet on a phone).
 */
export function RestartNote({ note }: { note: { text: string; title: string } }) {
  return (
    <ChipPopover chipClass="restart-note" chipTitle={note.title} chip={note.text} label={note.text} focus=".sf-row .btn">
      {(close) => (
        <>
          <h3>{note.text}</h3>
          <p className="sf-why">{note.title}</p>
          <div className="sf-row"><button type="button" className="btn small" onClick={close}>Close</button></div>
        </>
      )}
    </ChipPopover>
  );
}
