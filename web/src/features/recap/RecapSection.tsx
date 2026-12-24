import { useState } from "react";
import { browserStore } from "../../lib/drafts";
import { recapOn, setRecapOn } from "./recap";

/** The "Show what changed when I come back" switch, saved on this device (on by default). */
export function useRecapSetting(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => recapOn(browserStore()));
  return [on, (v: boolean) => { setRecapOn(browserStore(), v); setOn(v); }];
}

/** Notifications → Sounds and coming back: the second box, under the sounds. */
export function RecapSection({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <section className="hs-card">
      {/* One label: a tap on the text toggles the switch too. */}
      <label className="ch-head ch-switch-row">
        <span className="grow">
          <span className="ch-ttl big">Show what changed when I come back</span>
          <span className="muted small">
            After more than an hour away from the board on this device, one window lists what needs you, what finished
            and what is still working on every board. Saved on this device only.
          </span>
        </span>
        <input type="checkbox" role="switch" className="switch" aria-label="Show what changed when I come back" checked={on}
          onChange={(e) => onChange(e.target.checked)} />
      </label>
    </section>
  );
}
