import { useRef, useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { CloseIcon } from "../../components/icons";
import { toast } from "../../components/toast";

/** The one sample ticket offered on a brand-new first board: read-only, so it is safe to try. */
export const SAMPLE_TICKET = {
  title: "Explain this folder in a short report you can check",
  body: [
    "Read this folder and write a short report on what is in it and how it is put together. Do not change, add or delete any files in the folder.",
    "",
    "First look at what kind of folder this is: documents, code, or a mix. Write the report for that kind of folder, in plain words for someone who may not be technical.",
    "",
    "Save it as `report.md` in this ticket's outputs folder, covering:",
    "- What the folder is for, in two or three sentences",
    "- The main folders and files and what each is for",
    "- Only if it is a code project: how to install, run and test it",
    "- Where a newcomer should start reading",
    "",
    "Mark every statement: put \"(checked: <file name>)\" after something you saw in a file you read, and \"(guess)\" after something you worked out without reading it. Don't hide guesses.",
    "",
    "End the report with a section called \"How to check this report\":",
    "- 2 or 3 checks the reader can do themselves in a couple of minutes, chosen for this folder. Name the exact file or folder to open and what they should see there. For a code project, one check can be running the start command you gave and what should appear. For a folder of documents, don't suggest running anything.",
    "- One line on what a wrong answer would look like, such as a file that doesn't exist or a description that doesn't match what is inside.",
    "- One last line: checking a few concrete claims like this is how to judge any of Claude's work, and the parts marked \"(guess)\" are where to look first.",
  ].join("\n"),
};

/** After the first board is created: offer the sample ticket with a Start button. Dismissable. */
export function SampleOffer({ slug, onStarted, onDismiss }: {
  slug: string;
  onStarted: (t: Ticket) => void;
  onDismiss: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const starting = useRef(false);
  const start = async () => {
    if (starting.current) return;
    starting.current = true;
    setBusy(true);
    try {
      const t = await api.createTicket(slug, { ...SAMPLE_TICKET, status: "in_progress", mode: "auto" });
      onStarted(t);
    } catch (e) {
      toast(`Couldn't start the sample ticket: ${(e as Error).message}`, { tone: "error" });
      starting.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="banner info sample-offer" role="status">
      <span>
        <b>Try a first ticket:</b> “{SAMPLE_TICKET.title}”. It only reads your folder, changes nothing, and ends with a few ways to check its answer.
      </span>
      <button className="btn primary small" disabled={busy} onClick={start}>{busy ? "Starting…" : "Start"}</button>
      <button className="icon-btn" aria-label="Dismiss" title="No thanks" onClick={onDismiss}><CloseIcon size={12} /></button>
    </div>
  );
}
