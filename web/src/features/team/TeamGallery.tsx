// The teammate gallery: "Add a teammate". One row per built-in teammate under plain group headings, the reason line
// once ("because Claude is signed in"). "+" adds it with the defaults (to this board) and shows an Undo toast; a row
// opens the editor filled in (phone: in the sheet, with a back to the gallery; desktop: on the right). A row already
// on the team opens that teammate. "Start from scratch" opens an empty editor.
import { useEffect, useMemo, useState } from "react";
import { api, type GalleryEntry, type HuddleNotes, type HuddlePreset, type Level, type TeammateGallery } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { ChevronLeftIcon, PlusIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { dropLook, giveGalleryLook } from "../avatar/AvatarFace";
import { TeammateAvatar } from "./Team";
import { TeammateEditor, type EditorDraft } from "./TeammateEditor";
import { aiOf, modelName } from "./runsOn";
import { addedByText, addedText, aiAndModel, entryTitle, freeName, groupEntries, standInLine } from "./galleryText";
import { AI_NAMES } from "../../lib/models";
import { learnedCount, learnedTag } from "./learnedText";

export function TeamGallery({ slug, boardName, gallery, presets, notes, onClose, onOpen, onAdded, onScratch, onError }: {
  slug: string;
  boardName: string;
  gallery: TeammateGallery | null;
  /** The user's teammates (taken names, who added what). */
  presets: HuddlePreset[] | null;
  /** Every teammate's notes (GET /huddle-notes): an owned row shows "Learned N". */
  notes?: { notes: HuddleNotes; cap: number } | null;
  onClose: () => void;
  /** Open one of the user's teammates (a row already on the team, or one just added). */
  onOpen: (name: string) => void;
  /** A teammate was added or taken back: reload the lists. */
  onAdded: () => void;
  onScratch: () => void;
  onError: (msg: string) => void;
}) {
  const phone = usePhone();
  const entries = gallery?.entries ?? [];
  const groups = useMemo(() => groupEntries(entries), [entries]);
  // Desktop: the entry filled in on the right (the first not on the team yet); phone: the entry open in the sheet.
  const [picked, setPicked] = useState<string | null>(null);
  // Desktop: keep an entry not on the team yet filled in (the next one once the picked one is added).
  const pickedHave = !!entries.find((e) => e.name === picked)?.have;
  useEffect(() => {
    if (!phone && (!picked || pickedHave) && entries.length) setPicked((entries.find((e) => !e.have) ?? entries[0]).name);
  }, [phone, entries, pickedHave]);
  const [adding, setAdding] = useState<string | null>(null);
  const taken = (presets ?? []).map((p) => p.name);
  const ais = gallery?.ais ?? null;
  const d = gallery?.default;
  const defAi = d ? aiOf(ais, d.provider) : null;
  const startsOn = d ? aiAndModel(d.provider, d.model ? modelName(defAi, d.model) : null) : "";

  const undoable = (p: HuddlePreset, scope: Level, where: string) => {
    const provider = p.provider ?? "claude";
    const on = aiAndModel(provider, p.model ? modelName(aiOf(ais, provider), p.model, provider) : null);
    toast(addedText(p.name, on, where), {
      tone: "ok",
      action: {
        label: "Undo",
        run: () => { api.deleteHuddlePreset(slug, p.name, scope).then((r) => { void dropLook(p.name, r.presets).catch(() => {}); onAdded(); }, (e) => onError((e as Error).message)); },
      },
    });
  };

  const quickAdd = async (e: GalleryEntry) => {
    setAdding(e.name);
    try {
      const r = await api.addFromGallery(slug, e.name);
      await giveGalleryLook(r.teammate.name).catch(() => {});
      undoable(r.teammate, r.scope, r.where);
      onAdded();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setAdding(null);
    }
  };

  const open = (e: GalleryEntry) => {
    if (e.have) return onOpen(e.have.name);
    setPicked(e.name);
  };

  const entry = entries.find((e) => e.name === picked) ?? null;
  const editor = entry && !entry.have && (
    <GalleryEditor key={entry.name} slug={slug} boardName={boardName} entry={entry} gallery={gallery!} taken={taken} showFrom={!phone}
      onAdded={(p, scope) => {
        void giveGalleryLook(p.name).catch(() => {});
        undoable(p, scope, scope === "global" ? "all boards" : "this board");
        onAdded();
        onOpen(p.name);
      }} />
  );

  const reason = d && (
    <div className="gal-reason">
      <TeammateAvatar name={d.provider} size={24} />
      <span>New teammates start on <b>{startsOn}</b>, {d.reason}.{phone ? "" : " You can change it before adding."}</span>
    </div>
  );

  const list = (
    <div className="gal-list">
      {reason}
      {!gallery && <p className="muted small">Loading the gallery…</p>}
      {groups.map((g) => (
        <div key={g.title} role="group" aria-label={g.title} className="gal-group">
          <div className="tm-grp">{g.title}</div>
          {g.entries.map((e) => {
            const mine = e.have ? presets?.find((p) => p.name === e.have!.name) : null;
            const by = addedByText(mine?.addedBy);
            const ai = aiOf(ais, e.provider);
            const stand = standInLine(!!ai?.canRun, e.standIn);
            const learned = e.have && notes ? learnedTag(learnedCount(notes.notes[e.have.name], notes.cap)) : null;
            return (
              <div key={e.name} className={`gal-row${!phone && picked === e.name ? " sel" : ""}`}>
                <button type="button" className="gal-open" onClick={() => open(e)} aria-label={e.have ? `Open @${e.have.name}` : `${entryTitle(e.name)}: see it filled in`}>
                  <TeammateAvatar name={e.have?.name ?? e.name} size={phone ? 48 : 40} ai={mine?.provider ?? null} />
                  <span className="gal-text">
                    <b>{entryTitle(e.name)}</b>
                    <small>{by ? `${by} · ${AI_NAMES[mine?.provider ?? e.provider]}` : e.about}</small>
                    {!e.have && stand && <small className="gal-warn">{stand}</small>}
                  </span>
                </button>
                {e.have ? (
                  <span className="gal-tags">
                    <span className="gal-tag">On your team</span>
                    {learned && <span className="gal-tag learned">{learned}</span>}
                  </span>
                ) : (
                  <button type="button" className="icon-btn gal-add" onClick={() => quickAdd(e)} disabled={!!adding} aria-label={`Add @${freeName(e.name, taken)}`} title="Add with these defaults">
                    {adding === e.name ? <span className="spinner" aria-hidden /> : <PlusIcon size={20} />}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );

  // Phone: the list, or the picked entry's editor with a way back.
  if (phone && entry && !entry.have) {
    return (
      <Modal title={`Add ${entryTitle(entry.name)}`} onClose={onClose} className="gal-modal" bare>
        <div className="gal-phone-head">
          <button type="button" className="btn ghost" onClick={() => setPicked(null)}><ChevronLeftIcon size={16} />Gallery</button>
          <span className="tme-from">From the gallery's {entryTitle(entry.name)}</span>
        </div>
        {editor}
      </Modal>
    );
  }
  return (
    <Modal title="Add a teammate" onClose={onClose} className="gal-modal" wide>
      <div className="gal-body">
        {list}
        {!phone && <div className="gal-side">{editor || <p className="muted small">Pick one to see it filled in.</p>}</div>}
      </div>
      <div className="ro-foot">
        <button type="button" className="btn" onClick={onScratch}>Start from scratch</button>
      </div>
    </Modal>
  );
}

/** The editor filled in from an entry: its name (with -2 when taken), prompt, look and the board's default AI. */
function GalleryEditor({ slug, boardName, entry, gallery, taken, showFrom, onAdded }: {
  slug: string; boardName: string; entry: GalleryEntry; gallery: TeammateGallery; taken: string[]; showFrom: boolean;
  onAdded: (p: HuddlePreset, scope: Level) => void;
}) {
  const name = freeName(entry.name, taken);
  const draft: EditorDraft = {
    name, prompt: entry.prompt, provider: entry.provider, model: entry.model, effort: entry.effort, account: null,
    mode: entry.mode, lead: entry.lead, canEdit: entry.canEdit, workspace: entry.workspace, gallery: entry.name,
  };
  return (
    <TeammateEditor slug={slug} boardName={boardName} initial={draft} isNew scope="board" current={null} ais={gallery.ais} taken={taken}
      from={showFrom ? `From the gallery's ${entryTitle(entry.name)}` : undefined} saveLabel={(d) => (d.name ? `Add @${d.name}` : "Add")} onSaved={onAdded} />
  );
}
