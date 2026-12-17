// The left half of setup and of "Who joins next?": the close-up desk with the teammate who is about to join, what they
// say, and a nameplate to write on. Next to it: the faces to pick from and the line that says what it runs on.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PenIcon } from "../../components/icons";
import { reducedMotion } from "../../lib/motion";
import type { ProviderId } from "../../lib/models";
import { ANIMALS } from "../avatar/animals";
import { AVATAR_ANIMALS, type AvatarAnimal, type AvatarLook } from "../avatar/avatarLook";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { CloseUpDesk } from "../desk/CloseUpDesk";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { poseMarkup } from "../desk/poses";
import { RadioGroup } from "../desk/rows";
import { MAX_NAME, patLine, SOFTWARE } from "./joinText";

/** The face goes down, changes, and comes up again (ms down). */
const SWAP_MS = 150;
/** How long it hops when it arrives or is patted. */
const HOP_MS = 1100;
/** Names longer than this get smaller letters on the plate. */
const LONG_NAME = 14;

export function JoinStage({ name, look, says, working, plate, onPat, children }: {
  name: string;
  /** Null: nobody sits here yet. */
  look: AvatarLook | null;
  says: string;
  working?: boolean;
  plate: ReactNode;
  /** Patted: the caller says the line. */
  onPat?: (line: string) => void;
  /** Extra things in the scene: the step, "Surprise me", the second AI. */
  children?: ReactNode;
}) {
  const [drawn, setDrawn] = useState<AvatarLook | null>(null);
  const [down, setDown] = useState(false);
  const [hop, setHop] = useState(false);
  const hopTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const jump = () => {
    clearTimeout(hopTimer.current);
    setHop(true);
    hopTimer.current = setTimeout(() => setHop(false), HOP_MS);
  };
  useEffect(() => () => clearTimeout(hopTimer.current), []);
  const key = look && `${look.animal}|${look.tile}`;
  useEffect(() => {
    if (!look || reducedMotion()) return setDrawn(look);
    if (!drawn) {
      // Arriving: the empty desk for a moment, then they pop up from behind it.
      const t = setTimeout(() => { setDrawn(look); jump(); }, SWAP_MS);
      return () => clearTimeout(t);
    }
    if (drawn.animal === look.animal && drawn.tile === look.tile) return setDown(false);
    setDown(true);
    const t = setTimeout(() => { setDrawn(look); setDown(false); jump(); }, SWAP_MS);
    return () => clearTimeout(t);
  }, [key]);
  const face = drawn ?? look;
  return (
    <div className={`jn-stage${down ? " jn-down" : ""}${look ? "" : " jn-free"}`}>
      <CloseUpDesk height="100%" mate={face && { handle: name, look: face }} away={!!look && !drawn} state={working ? "working" : hop ? "done" : "plain"} plate={plate}>
        {look && onPat && <button type="button" className="jn-pat" aria-label={`Pat ${name}`} onClick={() => { jump(); onPat(patLine(look.animal, says)); }} />}
        <Says text={says} />
        {children}
      </CloseUpDesk>
    </div>
  );
}

/** The speech bubble: a new line fades in over the old one; while a name is being typed only the last one shows. */
function Says({ text }: { text: string }) {
  const [shown, setShown] = useState(reducedMotion() ? text : "");
  useEffect(() => {
    if (text === shown) return;
    if (reducedMotion()) return setShown(text);
    const t = setTimeout(() => setShown(text), SWAP_MS + 100);
    return () => clearTimeout(t);
  }, [text]);
  return <div className={`jn-says${shown === text && text ? "" : " off"}`} role="status">{shown}</div>;
}

/** The nameplate: a field to write the name on, and a small line under it. */
export function NamePlate({ value, was = "", onChange, sub, bad, readOnly }: {
  value: string;
  /** The name that comes back when the field is left empty. */
  was?: string;
  onChange?: (name: string) => void;
  sub: string;
  /** `sub` is why the name can't be used. */
  bad?: boolean;
  readOnly?: boolean;
}) {
  if (readOnly) return <span className="jn-plate"><b className={value.length > LONG_NAME ? "long" : undefined}>{value}</b><small>{sub}</small></span>;
  return (
    <span className="jn-plate">
      <label>
        <input className={`jn-name${value.length > LONG_NAME ? " long" : ""}`} value={value} maxLength={MAX_NAME} size={Math.max(3, value.length)} aria-label="Name" aria-invalid={bad || undefined}
          aria-describedby="jn-plate-sub" autoComplete="off" autoCapitalize="words" spellCheck={false} onFocus={(e) => e.target.select()} onBlur={() => { if (!value.trim()) onChange?.(was); }}
          onChange={(e) => onChange?.(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
        <PenIcon size={14} />
      </label>
      <small id="jn-plate-sub" className={bad ? "bad" : undefined} role={bad ? "alert" : undefined}>{sub}</small>
    </span>
  );
}

/** The twelve faces, one to pick. */
export function FaceGrid({ picked, onPick }: { picked: AvatarAnimal; onPick: (look: AvatarLook) => void }) {
  return (
    <RadioGroup label="Face" className="jn-faces">
      {AVATAR_ANIMALS.map((a) => (
        <button key={a} type="button" role="radio" aria-checked={a === picked} aria-label={ANIMALS[a].name} title={ANIMALS[a].name} onClick={() => onPick({ animal: a, tile: ANIMALS[a].tile })}>
          <AnimalHead animal={a} />
        </button>
      ))}
    </RadioGroup>
  );
}

/** A flat head without a tile. Fixed artwork, drawn from the known animal only. */
export function AnimalHead({ animal }: { animal: AvatarAnimal }) {
  return <svg viewBox="4 3 32 32" aria-hidden="true" focusable="false"><g dangerouslySetInnerHTML={{ __html: poseMarkup(animal, "plain", 0) }} /></svg>;
}

/** "Runs on Codex, so they can carry on when @claude rests" and Change. */
export function RunsLine({ ai, children, onChange }: { ai: ProviderId; children?: ReactNode; onChange: () => void }) {
  const saved = useSavedAvatars();
  return (
    <div className="jn-runs">
      <DeskFace mate={deskMate(ai, { saved })} size={28} still />
      <span>Runs on <b>{SOFTWARE[ai]}</b>{children}</span>
      <button type="button" className="link-btn" onClick={onChange}>Change</button>
    </div>
  );
}
