// Board settings → Checks and limits: the done check (with the one the board found in the folder), auto huddles, the
// big-change warning, and per run: the spending cap, the stalled-run flag and when a long chat starts fresh.
import { useEffect, useId, useState } from "react";
import { api } from "../../lib/api";
import { aboutPct, limitDollars, pctAndDollars } from "../../lib/plan";
import { DEFAULT_BUDGET } from "../huddle/huddleText";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { Group, Row, SwitchRow, UnitInput } from "./settingsParts";
import type { BoardForm } from "./useBoardForm";

export function ChecksSection({ f, slug, shown, otherNames }: {
  f: BoardForm;
  slug: string;
  /** The section is on screen: the suggestion is looked up then (it reads a few files in the board's folder). */
  shown: boolean;
  /** "Codex or Gemini": the other AIs in use, whose tickets the cap doesn't stop ("" when none). */
  otherNames: string;
}) {
  const id = useId();
  const planRate = usePlanRate();
  const [found, setFound] = useState<{ command: string; from: string | null } | null>(null);
  useEffect(() => {
    if (!shown || found) return;
    api.detectCheck(slug).then(setFound).catch(() => setFound({ command: "", from: null }));
  }, [shown]);
  return (
    <>
      <Group title="Before a ticket is done">
        <Row stack label="Done check" htmlFor={`${id}-check`}
          help="A command that runs in the ticket's copy when a run changed files and says it's done. If it fails, Claude fixes it; after 2 failed tries the ticket comes back to you. Empty: off.">
          <input id={`${id}-check`} className="mono" value={f.doneCheck} onChange={(e) => f.setDoneCheck(e.target.value)} spellCheck={false}
            placeholder="Off. e.g. npm test" autoCapitalize="off" autoCorrect="off" />
          {!f.doneCheck.trim() && found?.command && (
            <div className="check-suggest">
              <span>Found in {found.from ?? "your folder"}:</span>
              <code>{found.command}</code>
              <button type="button" className="btn small" onClick={() => f.setDoneCheck(found.command)}>Use it</button>
            </div>
          )}
        </Row>
        <SwitchRow label="Auto huddles" checked={f.autoHuddles} onChange={f.setAutoHuddles}
          help={`While you're away, ⭐ important or risky work gets a review huddle before it lands (budget ${pctAndDollars(DEFAULT_BUDGET, planRate)}).`} />
        <SwitchRow label="Second opinion: add a twin of each reviewer on another AI" checked={f.twinReviewers} onChange={f.setTwinReviewers}
          help="Each automatic review also asks the same reviewer on another AI that can run (Codex, Gemini or Grok when it runs on Claude). The summary puts what both found first. Twins on another AI run on that AI's plan." />
        <Row label="Warn about big changes" error={f.reviewError}
          help="The card shows how many lines you'd have to review, with a button to split the rest into tasks. Lock files and generated files aren't counted. 0: off.">
          {(ids) => <UnitInput ids={ids} value={f.reviewText} onChange={f.setReviewText} after="lines" invalid={!!f.reviewError} />}
        </Row>
      </Group>
      <Group title="Runs">
        <Row label="Spending cap per run" error={f.capError}
          help={<>
            A run pauses in the Inbox once it uses this much. Empty: no cap.
            {otherNames && ` Doesn't apply to ${otherNames} tickets: they stop at their plan's limit.`}
            {f.cap && aboutPct(f.cap, planRate) ? ` ${limitDollars(f.cap)} is ${aboutPct(f.cap, planRate)} of your 5-hour window.` : ""}
          </>}>
          {(ids) => <UnitInput ids={ids} value={f.capText} onChange={f.setCapText} before="$" inputMode="decimal" placeholder="No cap" invalid={!!f.capError} />}
        </Row>
        <Row label="Flag a stalled run after" error={f.stallError} help="A run with no output for this long shows in the Inbox; nothing is stopped. 0: off.">
          {(ids) => <UnitInput ids={ids} value={f.stallText} onChange={f.setStallText} after="min" invalid={!!f.stallError} />}
        </Row>
        <Row label="Start a long chat fresh above" error={f.freshError}
          help="A main ticket's chat bigger than this (in thousands) starts its next turn fresh from its status. Empty: the default, 150.">
          {(ids) => <UnitInput ids={ids} value={f.freshText} onChange={f.setFreshText} after="thousand" placeholder="150" invalid={!!f.freshError} />}
        </Row>
      </Group>
    </>
  );
}
