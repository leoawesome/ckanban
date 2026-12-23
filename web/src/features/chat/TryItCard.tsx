import { useDeskName } from "../ticket/DeskName";
import { useMemo } from "react";
import type { OutputFile, RunUndo, TryIt } from "../../lib/api";
import { TRY_MISSING } from "../board/cardState";
import { namedFiles } from "./filePaths";
import { Markdown } from "./Transcript";

const NONE: OutputFile[] = [];

/**
 * A run's "Try this" in the ticket's chat (the board's `tryIts`, placed by time after the run's last reply): one thing
 * the user can try that behaves differently now, or, amber, the warning that the run changed files and named none.
 * Web addresses and files that exist in it open with a tap; its HTML shows as typed and nothing in it loads by itself.
 */
export function TryItCard({ item, outputs = NONE, outputDir, changed }: {
  item: TryIt;
  /** The ticket's output files and their folder, and what this run changed (when the board recorded it): what a bare name may open. */
  outputs?: OutputFile[]; outputDir?: string; changed?: RunUndo["files"];
}) {
  const { Who } = useDeskName();
  const text = item.text.trim();
  const names = useMemo(() => namedFiles(outputs, outputDir, changed), [outputs, outputDir, changed]);
  return (
    <div className={`try-it${text ? "" : " warn"}`} role="note" aria-label={text ? "Try this" : "Nothing to try"}>
      <div className="try-it-title">{text ? "Try this" : "Nothing to try"}</div>
      <div className="try-it-text">{text ? <Markdown text={text} names={names} tagsAsTyped guarded /> : `${TRY_MISSING} ${Who} changed files but didn't say what now works differently.`}</div>
    </div>
  );
}
