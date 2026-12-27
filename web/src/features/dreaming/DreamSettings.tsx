// Dreaming's settings, behind the gear: a switch per board, the time, and what the nights used. Each saves by itself.
import { useState } from "react";
import { api, type DreamingState } from "../../lib/api";
import { FormError, LoadState, SavedNote, useSavedFlash } from "../../components/formParts";
import { Modal } from "../../components/Modal";
import { Row, SwitchRow } from "../settings/settingsParts";
import { usedText } from "./dreamText";

export function DreamSettings({ state, loadError, onRetry, onSaved, onClose }: {
  state: DreamingState | null;
  loadError: string | null;
  onRetry: () => void;
  onSaved: (state: DreamingState) => void;
  onClose: () => void;
}) {
  // The switches on their way to the board show their new place already.
  const [moving, setMoving] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [time, setTime] = useState<string | null>(null);
  const saved = useSavedFlash();
  const save = async (patch: Parameters<typeof api.setDreaming>[0]) => {
    setError(null);
    try {
      onSaved(await api.setDreaming(patch));
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  const toggle = async (what: "boards" | "suggest", slug: string, on: boolean) => {
    const key = `${what} ${slug}`;
    setMoving((m) => ({ ...m, [key]: on }));
    await save({ [what]: { [slug]: on } });
    setMoving(({ [key]: _, ...rest }) => rest);
  };
  const saveTime = async () => {
    const at = time;
    if (at && at !== state?.settings.at && await save({ at })) saved.flash();
    // A time picked meanwhile stays; an empty or refused one goes back to the saved time.
    setTime((t) => (t === at ? null : t));
  };
  // Closed with the time field still in use: that never blurs it.
  const close = () => { void saveTime(); onClose(); };
  return (
    <Modal title="Dreaming settings" className="drm-modal" focusDialog onClose={close} action={<button type="button" className="btn" onClick={close}>Done</button>}>
      <p className="tp-muted">Every night an AI reads what happened on these boards and improves what your AIs know. Two reviewers check each change first.</p>
      {!state ? <LoadState error={loadError} rows={4} onRetry={onRetry} /> : (
        <div className="drm-sets">
          <FormError>{error}</FormError>
          {state.settings.boards.map((b) => (
            <SwitchRow key={b.slug} label={b.name} checked={moving[`boards ${b.slug}`] ?? b.on} disabled={`boards ${b.slug}` in moving} onChange={(on) => void toggle("boards", b.slug, on)} />
          ))}
          <h3 className="drm-set-h">Suggested work</h3>
          <p className="tp-muted">The same night checks the ideas your AIs left alone and shows the best few, three at most, on top of Backlog. Nothing starts without you.</p>
          <div role="group" aria-label="Suggested work">
            {state.settings.boards.map((b) => (
              <SwitchRow key={b.slug} label={b.name} checked={moving[`suggest ${b.slug}`] ?? !!b.suggest} disabled={`suggest ${b.slug}` in moving} onChange={(on) => void toggle("suggest", b.slug, on)} />
            ))}
          </div>
          <h3 className="drm-set-h">Every night</h3>
          <Row label={<>Time <SavedNote shown={saved.shown} /></>}>
            {({ label }) => <input type="time" value={time ?? state.settings.at} data-saved={state.settings.at} aria-labelledby={label}
              onChange={(e) => setTime(e.target.value)} onBlur={() => void saveTime()} />}
          </Row>
          <Row label={`Used in the last ${state.used.days} days`} help={usedText(state.used)}>{null}</Row>
        </div>
      )}
    </Modal>
  );
}
