// "Who joins next?": a new teammate sits down at the desk. "Good at" is the gallery (who they are and their instructions)
// or someone new the user describes; then a face, a name and what it runs on, with the reason. It loads what it needs, so
// every place that adds a teammate opens it with a board and what to do after: Team, New ticket, an empty list.
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useSetupVisit } from "./setupVisit";
import { useSetupGallery } from "./useSetupGallery";
import { FormError } from "../../components/formParts";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { useTeammates } from "../../hooks/useTeammates";
import { api } from "../../lib/api";
import { reducedMotion } from "../../lib/motion";
import type { GalleryEntry } from "../../lib/api/types/huddle";
import { dropLook, loadAvatars, saveAvatar, useSavedAvatars } from "../avatar/AvatarFace";
import { avatarFor, type AvatarLook } from "../avatar/avatarLook";
import { DeskFace } from "../desk/DeskFace";
import { RadioGroup } from "../desk/rows";
import { entryTitle, freeName, groupEntries } from "../team/galleryText";
import { aiOf, switchAi, type RunsOn } from "../team/runsOn";
import { RunsOnSheet } from "../team/RunsOnSheet";
import { clockTime } from "../usage/limitText";
import { FaceGrid, JoinStage, NamePlate, RunsLine } from "./JoinStage";
import { handleOf, HELLO, MAX_NAME, nameProblem, roleLook, NEW_NAME, promptFrom, roleHello, shortList, startsOn } from "./joinText";

/** A `does` line is at most this long (the server's MAX_DOES). */
const MAX_DOES = 140;
/** "Someone new": no gallery entry. */
const NEW = "";

type Props = {
  slug: string;
  onClose: () => void;
  /** They joined (or left again with Undo): reload the lists. `name`: the handle, null after Undo. */
  onJoined?: (name: string | null) => void;
  /** Open one who is on the team already. Left out: they are shown but can't be opened. */
  onOpen?: (name: string) => void;
};

export function AddTeammate(props: Props) {
  return <Setup key={props.slug} {...props} />;
}

function Setup({ slug, onClose, onJoined, onOpen }: Props) {
  const phone = usePhone();
  const saved = useSavedAvatars();
  const { mates, reload, error: listError, retry } = useTeammates(slug);
  const { gallery, error: galleryError, load } = useSetupGallery(slug);
  const [err, setErr] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const retryButton = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const recoverFocus = useRef(false);
  const loadError = [galleryError, listError].filter(Boolean).join(" ");
  const tryAgain = async () => {
    if (retrying) return;
    recoverFocus.current = true;
    setRetrying(true);
    await Promise.all([galleryError && load(), listError && retry()]);
    setRetrying(false);
  };
  useEffect(() => {
    if (!recoverFocus.current || retrying || (!loadError && !(gallery && mates))) return;
    recoverFocus.current = false;
    if (loadError) retryButton.current?.focus();
    else form.current?.querySelector<HTMLInputElement>("input.jn-name")?.focus();
  }, [retrying, loadError, gallery, mates]);

  const [role, setRole] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [tab, setTab] = useState<"role" | "face">("role");
  // null: as the choice on the left gives it.
  const [typed, setTyped] = useState<string | null>(null);
  const [look, setLook] = useState<AvatarLook | null>(null);
  const [runs, setRuns] = useState<RunsOn | null>(null);
  const [own, setOwn] = useState("");
  const [line, setLine] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const visit = useSetupVisit(busy);
  const ownField = useRef<HTMLTextAreaElement>(null);
  const ownId = useId();

  const entries = gallery?.entries ?? [];
  const short = shortList(entries);
  const at = role ?? short[0]?.name ?? NEW;
  const entry = at === NEW ? null : entries.find((e) => e.name === at) ?? null;
  const taken = (mates?.teammates ?? []).map((m) => m.name);
  // The gallery's handle ("qa") when the name is left as it is, with a number when someone has it.
  const free = entry ? freeName(entry.name, taken) : freeName(handleOf(NEW_NAME), taken);
  const was = `${entry ? entryTitle(entry.name) : NEW_NAME}${/-\d+$/.exec(free)?.[0].replace("-", " ") ?? ""}`.slice(0, MAX_NAME);
  const name = typed?.trim().replace(/\s+/g, " ") || was;
  const handle = name === was ? free : handleOf(name) || freeName("teammate", taken);
  const problem = nameProblem(handle, taken);
  const faceOf = (e: GalleryEntry | null) => roleLook(e ? `${entryTitle(e.name)} ${e.name} ${e.about}` : NEW_NAME, gallery?.faces);
  const description = own.trim().replace(/\s+/g, " ").slice(0, MAX_DOES);
  const face = look ?? roleLook(`${name} ${handle} ${entry?.about ?? description}`, gallery?.faces);

  const boss = mates?.teammates.find((m) => m.isDefault) ?? null;
  const start = gallery && startsOn(gallery.ais, boss && { name: boss.name, ai: boss.runsOn.ai }, gallery.default.provider);
  const first: RunsOn | null = gallery && start && (start.ai === gallery.default.provider
    ? { provider: start.ai, model: gallery.default.model, effort: gallery.default.effort }
    : (() => { const ai = aiOf(gallery.ais, start.ai); return ai ? { ...switchAi(ai, gallery.default.effort), model: null } : { provider: start.ai, model: null, effort: null }; })());
  const on = runs ?? first;
  const onAi = on && aiOf(gallery?.ais, on.provider);
  // It can be added while its AI can't work; the line says so.
  const cant = onAi && !onAi.canRun ? (onAi.atLimit ? (onAi.resetAt ? `Rests till ${clockTime(onAi.resetAt)}.` : "Out of credit now.") : onAi.why) : null;
  const why = runs ? "" : start?.why ?? "";

  const [opening, setOpening] = useState<string | null>(null);
  // The picker offers animals only. Picking the original one can give it a different tile.
  const originalFace = faceOf(entry);
  const dirty = !!own.trim() || name !== was || at !== (short[0]?.name ?? NEW)
    || face.animal !== originalFace.animal
    || on?.provider !== first?.provider || on?.model !== first?.model || on?.effort !== first?.effort;

  const choose = (e: GalleryEntry | null) => {
    setRole(e?.name ?? NEW);
    setLine(null);
    setErr(null);
    // The field for what they do opens under the choices: bring it in sight.
    if (!e) requestAnimationFrame(() => ownField.current?.scrollIntoView?.({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" }));
  };
  const does = entry ? entry.about : "You say what they do";

  const welcome = async () => {
    if (busy || problem || !on) return;
    if (!entry && !own.trim()) {
      setErr("Say what they do first.");
      setTab("role");
      ownField.current?.focus();
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const created = await api.saveHuddlePreset(slug, {
        name: handle, label: name, ...on,
        ...(entry ? { prompt: entry.prompt, gallery: entry.name, mode: entry.mode, lead: entry.lead, canEdit: entry.canEdit, workspace: entry.workspace }
          : { prompt: promptFrom(name, own), does: description, mode: "tagged", lead: false, canEdit: false, workspace: "shared" }),
      }, "global");
      // Older preset-only boards return no ID and keep looks under the preset handle.
      const id = created?.botId ?? created?.name ?? handle;
      if (look) await saveAvatar(id, look).catch(() => toast("Couldn’t save the face. Change it in Team."));
      else await loadAvatars(true);
      // Nobody started at new tickets yet: they do.
      if (mates && !mates.default) await api.setDefaultTeammate(slug, id, "global").catch(() => {});
      if (!visit.current()) return;
      toast(<><b>@{handle}</b> joined. Call them over with @{handle} on any ticket.</>, {
        tone: "ok",
        // The first one has the new tickets and jobs, and nobody could take them over: no Undo (Team deletes or swaps it later).
        action: !mates?.default ? undefined : { label: "Undo", run: () => { api.deleteHuddlePreset(slug, handle, "global").then((r) => { void dropLook(id, r.presets).catch(() => {}); onJoined?.(null); }, (e) => toast((e as Error).message, { tone: "error" })); } },
      });
      onJoined?.(id);
      onClose();
    } catch (e) {
      if (!visit.current()) return;
      setErr((e as Error).message);
      setBusy(false);
      void reload();
    }
  };

  const option = (e: GalleryEntry | null) => {
    if (e?.have) {
      const m = mates?.teammates.find((x) => x.name === e.have!.name);
      return (
        <button key={e.name} type="button" className="jn-role have" disabled={!onOpen} onClick={() => dirty ? setOpening(e.have!.name) : onOpen?.(e.have!.name)}>
          <DeskFace mate={{ handle: e.have.name, look: avatarFor(e.have.name, saved) }} size={phone ? 36 : 40} still />
          <span><b>{entryTitle(e.name)}</b><small>On your team as @{e.have.name}</small></span>
        </button>
      );
    }
    const on = at === (e?.name ?? NEW);
    return (
      <button key={e?.name ?? "new"} type="button" role="radio" aria-checked={on} className="jn-role" onClick={() => choose(e)}>
        <DeskFace mate={{ handle: e?.name ?? "new", look: faceOf(e) }} size={phone ? 36 : 40} still />
        <span><b>{e ? entryTitle(e.name) : "Someone new"}</b><small>{e ? e.about : "You say what they do"}</small></span>
      </button>
    );
  };
  const roles = (
    <div className="jn-roles-box">
      <RadioGroup label="Good at" className="jn-roles">
        {all ? groupEntries(entries).map((g) => <div key={g.title} role="presentation" className="jn-role-group"><span className="jn-role-title">{g.title}</span>{g.entries.map(option)}</div>) : short.map(option)}
        {all ? <div role="presentation" className="jn-role-group">{option(null)}</div> : option(null)}
      </RadioGroup>
      {entries.length > short.length && <button type="button" className="link-btn jn-all" aria-expanded={all} onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show all ${entries.length}`}</button>}
      {!entry && (
        <div className="jn-field">
          <label htmlFor={ownId}>What do they do?</label>
          <textarea id={ownId} ref={ownField} rows={2} maxLength={2000} value={own} placeholder="Writes our release notes every Friday, short and friendly." onChange={(e) => { setOwn(e.target.value); setErr(null); }} />
        </div>
      )}
    </div>
  );
  const faces = <FaceGrid picked={face.animal} onPick={(l) => { setLook(l); setLine(HELLO[l.animal]); }} />;

  // Into the page itself: opened from the Team side panel, it would sit in that panel's layer, under the floating chats.
  return createPortal(
    <Modal dirtyRef={visit.dirtyRef} title="Who joins next?" onClose={() => { if (!busy) onClose(); }} className="jn-add" wide focusDialog guard={!busy && dirty} guardKind="changes">
      <fieldset disabled={busy} style={{ display: "contents" }} {...(busy && { inert: "" })}>
      <div className="jn jn-join" ref={form}>
        <JoinStage name={name} look={gallery && mates ? face : null} says={line ?? roleHello(entry?.name ?? null, name)} onPat={setLine}
          plate={gallery && mates ? <NamePlate value={typed ?? was} was={was} onChange={(v) => { setTyped(v === was ? null : v); setLine(null); setErr(null); }} sub={problem ?? does} bad={!!problem} /> : null} />
        <section className="jn-side">
          <div className="jn-in">
            {loadError && <div role="alert">
              <p className="muted">{loadError}</p>
              <button ref={retryButton} type="button" className="btn" disabled={retrying} onClick={() => void tryAgain()}>Try again</button>
            </div>}
            {(retrying || (!loadError && (!gallery || !mates))) && (
              <p className="muted" role="status"><span className="spinner" aria-hidden /> {retrying ? "Trying again…" : "One moment…"}</p>
            )}
            {gallery && mates && (
              <>
                {phone && (
                  <div className="segmented jn-tabs" role="tablist" aria-label="Choose">
                    {([["role", "Good at"], ["face", "Face"]] as const).map(([id, label]) => (
                      <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "on" : undefined} onClick={() => setTab(id)}>{label}</button>
                    ))}
                  </div>
                )}
                {(!phone || tab === "role") && roles}
                {(!phone || tab === "face") && faces}
                <div className="jn-runs-box">
                  {on && <RunsLine ai={on.provider} onChange={() => setChanging(true)}>{!phone && why}</RunsLine>}
                  {cant && <p className="jn-still">{cant}</p>}
                </div>
                <FormError>{err}</FormError>
              </>
            )}
          </div>
          <div className="jn-foot">
            <button type="button" className="btn primary" disabled={busy || !!problem || !on || !mates} onClick={() => void welcome()}>{busy && <span className="spinner" aria-hidden />}Welcome {name}</button>
          </div>
        </section>
      </div>
      </fieldset>
      {opening && (
        <ConfirmDialog title="Discard changes?" confirmLabel="Discard" onCancel={() => setOpening(null)} onConfirm={() => onOpen?.(opening)}>
          Your changes to this teammate will be lost.
        </ConfirmDialog>
      )}
      {changing && on && gallery && (
        <RunsOnSheet title={`What does ${name} run on?`} ais={gallery.ais} value={on} note="The name and face you picked will stay."
          onDone={(v) => { setRuns(v); setChanging(false); }} onClose={() => setChanging(false)} />
      )}
    </Modal>,
    document.body,
  );
}
