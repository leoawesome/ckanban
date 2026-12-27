import { useState } from "react";
import { Select } from "../../components/Select";
import { playSound } from "./soundPlayer";
import { loadSoundSettings, saveSoundSettings, SOUND_NAMES, type SoundEvent, type SoundName } from "./sounds";

const ROWS: { event: SoundEvent; title: string; hint: string }[] = [
  { event: "urgent", title: "When something is urgent", hint: "Once for each urgent alert, unless its notification reaches this device" },
  { event: "needYou", title: "When any other ticket needs you", hint: "Questions, a review, a failed run: these also come in your next summary" },
  { event: "finished", title: "When a ticket finishes", hint: "Its run ends or it moves to Done, on the board on screen" },
];

/** Whether any sound is on, for the Notifications list's line. */
export function soundsOn(): boolean {
  const s = loadSoundSettings();
  return s.urgent !== "off" || s.needYou !== "off" || s.finished !== "off";
}

/** Notifications window, "Sounds and coming back": a sound per event, kept in this browser (sounds.ts). */
export function SoundsSection({ onSaved }: { onSaved: () => void }) {
  const [s, setS] = useState(loadSoundSettings);
  const pick = (event: SoundEvent, name: SoundName) => {
    const next = { ...s, [event]: name };
    setS(next);
    saveSoundSettings(next);
    onSaved();
    playSound(name, true);
  };
  return (
    <section className="hs-card hs-sounds">
      <div className="ch-ttl big">Sounds on this device</div>
      {ROWS.map((r, i) => (
        <div key={r.event} className={`ch-head hs-stack${i ? " hs-sep" : ""}`}>
          <div className="grow">
            <div className="ch-ttl">{r.title}</div>
            <div className="muted small">{r.hint}</div>
          </div>
          <div className="hs-sound-ctl">
            <Select ariaLabel={`Sound ${r.title.toLowerCase()}`} value={s[r.event]} onChange={(n) => pick(r.event, n)} options={SOUND_NAMES} />
            <button type="button" className="btn" disabled={s[r.event] === "off"} aria-label={`Play the sound ${r.title.toLowerCase()}`}
              onClick={() => playSound(s[r.event], true)}>Play</button>
          </div>
        </div>
      ))}
      <div className="muted small">Sounds play only while the board is open. Each computer and phone keeps its own choice.</div>
    </section>
  );
}
