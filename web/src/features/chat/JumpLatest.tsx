import { ArrowDownIcon } from "../../components/icons";

/** The round arrow back to the newest message, "↓ New" once something arrived while reading further up. Put it in a
 *  `.chat-jump`, right after the log: that anchor has no height, so the arrow floats over the messages (MASTER §9). */
export function JumpLatest({ fresh, onClick }: { fresh: boolean; onClick: () => void }) {
  return (
    <button className={`jump-latest${fresh ? " fresh" : ""}`} onClick={onClick}
      aria-label={fresh ? "New messages: jump to the latest" : "Jump to the latest message"} title={fresh ? "New messages" : "Jump to latest"}>
      <ArrowDownIcon size={14} />{fresh && <span>New</span>}
    </button>
  );
}
