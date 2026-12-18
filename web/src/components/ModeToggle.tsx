import type { TicketMode } from "../lib/api";
import { ChatIcon, BoltIcon } from "./icons";
import { KeyHint } from "./KeyHint";

const OPTIONS: { value: TicketMode; label: string; hint: string }[] = [
  { value: "interview", label: "Interview me first", hint: "Your teammate asks questions first, then does the work." },
  { value: "auto", label: "Just do it", hint: "Your teammate works on its own and reports back." },
];

/** The one short sentence for a mode (shown under the toggle, so it needs no label); `ai` names who works ("Codex"). */
export const modeHint = (m: TicketMode, ai = "Your teammate") => (OPTIONS.find((o) => o.value === m)?.hint ?? "").replace(/^Your teammate\b/, ai);

/** `keyHint`: the key that switches between the two (shown while ⌘ is held). `ai`: who works ("@codex"). */
export function ModeToggle({ value, onChange, disabled, keyHint, ai, compact }: { compact?: boolean; value: TicketMode; onChange: (m: TicketMode) => void; disabled?: boolean; keyHint?: string; ai?: string }) {
  return (
    <div className="segmented" role="radiogroup" aria-label={ai ? `How ${ai} works on this ticket` : "How the ticket starts"}>
      {OPTIONS.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} title={modeHint(o.value, ai)} disabled={disabled}
          className={value === o.value ? "on" : ""} onClick={() => onChange(o.value)}>
          {compact ? (o.value === "interview" ? <><ChatIcon size={16} />Ask first</> : <><BoltIcon size={16} />{o.label}</>) : o.label}
        </button>
      ))}
      {keyHint && <KeyHint keys={keyHint} />}
    </div>
  );
}
