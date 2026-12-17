import { useDeskName } from "../ticket/DeskName";
import type { TryIt } from "../../lib/api";
import { TRY_MISSING } from "../board/cardState";

/**
 * A run's "Try this" in the ticket's chat (the board's `tryIts`, placed by time after the run's last reply): one thing
 * the user can try that behaves differently now, or, amber, the warning that the run changed files and named none.
 */
export function TryItCard({ item }: { item: TryIt }) {
  const { Who } = useDeskName();
  const text = item.text.trim();
  return (
    <div className={`try-it${text ? "" : " warn"}`} role="note" aria-label={text ? "Try this" : "Nothing to try"}>
      <div className="try-it-title">{text ? "Try this" : "Nothing to try"}</div>
      <div className="try-it-text">{text || `${TRY_MISSING} ${Who} changed files but didn't say what now works differently.`}</div>
    </div>
  );
}
