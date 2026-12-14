// "Who works on it" in the New ticket form: one avatar per AI (Claude's fox, Codex's owl, Gemini's rabbit, Grok's cat, or
// the looks the user gave them), in GET /api/providers' order, its name and the model it would run on under it, the picked one with the accent ring. An AI that is installed
// but not signed in shows faded and can't be picked, with a plain line on how to sign in; one that isn't installed
// isn't listed (useProviders).
import { useRef, type KeyboardEvent } from "react";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { isProviderId, type ProviderId } from "../../lib/models";
import { signInStep } from "../../lib/aiModels";
import { hostKind } from "../../lib/host";
import { AvatarFace, useAvatar, useBotName } from "../avatar/AvatarFace";

export interface AiChoice {
  id: ProviderId;
  /** The model it would run on, in words ("Opus", "GPT-5.5 Codex"). */
  model: string;
  /** Can't be picked now: shown faded with "Not signed in". */
  off: boolean;
}

/** The AIs the pick lists: Claude always, every other one once it is installed. */
export function aiChoices(list: ProviderInfo[] | null, modelOf: (id: ProviderId) => string): AiChoice[] {
  const out: AiChoice[] = [{ id: "claude", model: modelOf("claude"), off: false }];
  for (const p of list ?? []) {
    // An id this page doesn't know yet (a newer server) has no bot to draw: left out until the page updates.
    if (p.id === "claude" || !p.installed || !isProviderId(p.id)) continue;
    out.push({ id: p.id, model: modelOf(p.id), off: p.signedIn === false });
  }
  return out;
}

export function AiPick({ choices, value, onChange, disabled }: {
  choices: AiChoice[];
  value: ProviderId;
  onChange: (id: ProviderId) => void;
  disabled?: boolean;
}) {
  const group = useRef<HTMLDivElement>(null);
  // A radio group: the arrows move to the next AI that can be picked and pick it.
  const onKey = (e: KeyboardEvent) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const open = choices.filter((c) => !c.off);
    const i = open.findIndex((c) => c.id === value);
    const next = open[(i + step + open.length) % open.length];
    if (!next) return;
    onChange(next.id);
    group.current?.querySelector<HTMLElement>(`[data-ai="${next.id}"]`)?.focus();
  };
  const offList = choices.filter((c) => c.off);
  const mac = hostKind() === "mac";
  return (
    <>
      {/* Four or more share the row evenly on a phone (styles.css .ai-pick.many), so every AI stays in one row. */}
      <div className={`ai-pick${choices.length > 3 ? " many" : ""}`} role="radiogroup" aria-labelledby="ai-pick-label" ref={group} onKeyDown={onKey}>
        {choices.map((c) => <AiOption key={c.id} choice={c} on={c.id === value} disabled={disabled} onPick={() => onChange(c.id)} />)}
      </div>
      {offList.map((off) => {
        const step = signInStep(off.id, mac);
        return (
          <p key={off.id} className="ai-pick-hint" id={`ai-pick-hint-${off.id}`}>
            <AiName id={off.id} /> isn't signed in. {step.text}{step.command && <>, run <code>{step.command}</code></>}, then come back.
          </p>
        );
      })}
    </>
  );
}

function AiName({ id }: { id: ProviderId }) {
  return <>{useBotName(id)}</>;
}

function AiOption({ choice, on, disabled, onPick }: { choice: AiChoice; on: boolean; disabled?: boolean; onPick: () => void }) {
  const look = useAvatar(choice.id);
  const name = useBotName(choice.id);
  return (
    <button type="button" role="radio" aria-checked={on} data-ai={choice.id} data-tile={look.tile} className="ai-pick-opt" tabIndex={on ? 0 : -1}
      aria-disabled={choice.off || undefined} aria-describedby={choice.off ? `ai-pick-hint-${choice.id}` : undefined} disabled={disabled}
      onClick={() => { if (!choice.off) onPick(); }}>
      <AvatarFace look={look} size={52} />
      <span className="ai-pick-name">{name}</span>
      <small>{choice.off ? "Not signed in" : choice.model}</small>
    </button>
  );
}
