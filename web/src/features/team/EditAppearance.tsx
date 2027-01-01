import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Modal } from "../../components/Modal";
import { usePhone } from "../../hooks/usePhone";
import { FacePicker } from "../avatar/AvatarEditor";
import { AvatarFace, loadAvatars } from "../avatar/AvatarFace";
import { avatarFor, type AvatarLook, type SavedAvatars } from "../avatar/avatarLook";
import { sameLook } from "../avatar/avatarEditorText";
import { homePath, post, type Profile } from "./botHome";

interface Appearance {
  profile: Profile;
  faces: SavedAvatars;
  people: { id: string; label: string }[];
  nameError?: string;
  faceError?: string;
}

export function takenBy({ people, faces }: Appearance, id: string, look: AvatarLook) {
  const names = people.filter(p => p.id !== id && sameLook(avatarFor(p.id, faces), look)).map(p => p.label);
  if (sameLook(avatarFor("you", faces), look)) names.push(names.length ? "you" : "You");
  if (!names.length) return "";
  return new Intl.ListFormat("en").format(names) + (names.length === 1 && names[0] !== "You" ? " has" : " have") + " this same face.";
}

interface Props { slug: string; id: string; onClose: () => void; onSaved: () => void }

export function EditAppearance({ slug, id, onClose, onSaved }: Props) {
  const path = homePath(slug, id) + "/appearance";
  const phone = usePhone();
  const [base, setBase] = useState<Appearance>();
  const [name, setName] = useState("");
  const [look, setLook] = useState<AvatarLook>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    let live = true;
    post<Appearance>(path).then(r => {
      if (!live) return;
      setBase(r);
      setName(r.profile.label);
      setLook(avatarFor(id, r.faces));
    }, e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [path, id]);
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);

  const label = name.trim();
  const long = [...label].length > 40;
  const changeFace = base && look && !sameLook(look, avatarFor(id, base.faces));
  const changeName = base && label !== base.profile.label;
  const taken = base && look && takenBy(base, id, look);
  async function save() {
    if (!base || !look || busy || !label || long) return;
    setBusy(true);
    setError("");
    try {
      const r = await post<Appearance>(path, {
        expected: { profile: base.profile, face: base.faces[id] ?? null },
        label: changeName ? label : undefined, face: changeFace ? look : undefined,
      });
      // Keep the draft intact, but retry against what actually landed.
      setBase(r);
      if (changeName && !r.nameError) onSaved();
      if (changeFace && !r.faceError) await loadAvatars(true);
      if (!r.nameError && !r.faceError) return onClose();
      setError([
        changeName && (r.nameError ? "Name failed. " + r.nameError : "Name saved."),
        changeFace && (r.faceError ? "Face failed. " + r.faceError : "Face saved."),
      ].filter(Boolean).join(" "));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <Modal className="tp-sheet appearance" title="Edit name and face" onClose={() => { if (!busy) onClose(); }}>
      {base && look ? <div className="appearance-picks">
        <div className="ave-pv">
          <AvatarFace look={look} size={84} />
          <label>Name
            <input className="tp-field" autoFocus={!phone} disabled={busy} value={name} onChange={e => setName(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void save(); }} />
            <span className="tp-muted">You still tag it as @{base.profile.name}.</span>
          </label>
        </div>
        {long && <p role="alert">Use up to 40 characters.</p>}
        {taken && <p className="tp-changed" role="status">{taken}</p>}
        <FacePicker look={look} pick={setLook} disabled={busy} compact />
      </div> : !error && <p role="status">Loading…</p>}
      {error && <p ref={alert} role="alert" tabIndex={-1} className="tp-changed">{error}</p>}
      <div className="tp-foot">
        <button className="btn primary" disabled={!base || !label || long || busy} onClick={save}>{busy ? "Saving…" : "Save"}</button>
        <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </Modal>, document.body,
  );
}
