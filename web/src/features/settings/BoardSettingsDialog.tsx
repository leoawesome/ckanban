// Board settings for an existing board: a window over the board (Modal, the Automations frame) with the six sections
// in a side list, each with a one-line summary, and the open section on the right. One Save at the bottom covers the
// whole window. Phone: full screen, the section list first; a tap opens that section on its own screen with a back
// arrow, and the Save bar shows only while something changed. Form state and the save body: useBoardForm.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Profile } from "../../lib/api";
import { AI_NAMES } from "../../lib/aiModels";
import { machine } from "../../lib/host";
import { tildePath } from "../../app/appState";
import { useProviders } from "../../hooks/useProviders";
import { usePhone } from "../../hooks/usePhone";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { useBackEntry } from "../../app/backEntry";
import { Modal, ModalCancel } from "../../components/Modal";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ChecklistIcon, ChevronRightIcon, FolderIcon, PlugIcon, ShieldCheckIcon, SlidersIcon, SparklesIcon } from "../../components/icons";
import { PhoneBar } from "../schedules/AutomationsDialog";
import { aiCards, aisInUse, orList } from "./AiSection";
import { AiSection } from "./AiSection";
import { GeneralSection } from "./GeneralSection";
import { WorkSection } from "./WorkSection";
import { ChecksSection } from "./ChecksSection";
import { TasksGroup, useBoardTeammates } from "./TasksGroup";
import { ToolsSection } from "./ToolsSection";
import { useBoardForm } from "./useBoardForm";
import {
  aiSummary, checksSummary, generalSummary, IDLE_NOTE, problemText, SAVED_NOTE, SAVED_SHOW_MS, SECTIONS, toolsSummary, unsavedText, workSummary, type SectionId,
} from "./boardSettingsText";

const ICONS: Record<SectionId, ReactNode> = {
  general: <SlidersIcon size={16} />,
  ai: <SparklesIcon size={16} />,
  tasks: <ChecklistIcon size={16} />,
  work: <FolderIcon size={16} />,
  checks: <ShieldCheckIcon size={16} />,
  tools: <PlugIcon size={16} />,
};

export function BoardSettingsDialog({ profile, onClose, onSaved, onDeleted, onManageAccounts, onOpenTeam }: {
  profile: Profile;
  onClose: () => void;
  /** Saved: the window stays open and says so; the board reloads its list of boards. */
  onSaved: (p: Profile, starterChanged?: boolean) => void;
  onDeleted: () => void;
  /** Close and open the header usage panel's account list (Claude accounts are switched there, for every board). */
  onManageAccounts: () => void;
  /** Close and open this teammate in the Team screen. */
  onOpenTeam?: (name: string) => void;
}) {
  const f = useBoardForm(profile);
  const phone = usePhone();
  const list = useProviders();
  const [active, setActive] = useState<SectionId>("general");
  /** Phone only: the picked section's screen is showing (else the list). */
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [ticketCount, setTicketCount] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteName, setDeleteName] = useState("");
  const pane = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLElement>(null);
  const main = useRef<HTMLDivElement>(null);
  // The board as last saved: the "only when changed" fields (done check, big-change lines) compare against it. The
  // profile prop only catches up once the board reloads its list, so a second save soon after would use stale values.
  const savedProfile = useRef(profile);
  const team = useBoardTeammates(profile.slug);
  const [pick, setPick] = useState<string | null>(null);
  const [corePick, setCorePick] = useState<string | null>(null);
  const savedCore = team.list?.coreAgent ?? "";
  const core = corePick ?? savedCore;
  const savedLocal = core ? team.list?.boardOverride ?? "" : team.list?.default ?? "";
  const local = pick ?? savedLocal;
  const starter = local || core;
  const changedCore = core !== savedCore;
  const changedLocal = local !== savedLocal;
  const changedStarter = changedCore || changedLocal;
  const dirty = f.dirty || (!f.saving && changedStarter);
  const ask = useDiscardAsk(dirty);

  useEffect(() => {
    api.ticketCount(profile.slug).then((n) => setTicketCount(n.total)).catch(() => {});
  }, [profile.slug]);

  const open = (id: SectionId) => {
    setActive(id);
    setPhoneOpen(true);
  };
  // Each section opens at its top (the pane is shared, and may have been hidden while it moved).
  useEffect(() => { if (pane.current) pane.current.scrollTop = 0; }, [active, phoneOpen]);
  // Phone: focus follows the screen: the back arrow when a section opens, its row in the list when going back (the
  // other screen is hidden, so focus left there would be lost).
  const wasOpen = useRef(false);
  useEffect(() => {
    const was = wasOpen.current;
    wasOpen.current = phoneOpen;
    if (!phone || was === phoneOpen) return;
    const to = phoneOpen
      ? main.current?.querySelector<HTMLElement>(".auto-phone-bar button")
      : side.current?.querySelector<HTMLElement>(`[data-sec="${active}"]`);
    to?.focus();
  }, [phone, phoneOpen]);
  // Phone: Back from a section goes to the list first (the window's own entry closes it after that). Changes stay:
  // one Save covers every section.
  const back = () => setPhoneOpen(false);
  useBackEntry(phone && phoneOpen, back);

  const n = f.changed.count + Number(changedStarter);
  const changedSecs = new Set(f.changed.sections);
  if (changedStarter) changedSecs.add("ai");
  const errSecs = new Set(f.problems.map((p) => p.section));
  const problem = f.problems[0];
  const saved = justSaved && n === 0;
  useEffect(() => { if (n > 0) setJustSaved(false); }, [n]);
  // A save error is about the values as sent: it goes once the form changes, so "Fix … in <section>" shows again.
  useEffect(() => { f.setErr(null); }, [f.formKey]);
  // Phone: the Save bar shows "Saved…" for a moment after a save, then hides (it shows only while something changed).
  useEffect(() => {
    if (!phone || !saved) return;
    const t = setTimeout(() => setJustSaved(false), SAVED_SHOW_MS);
    return () => clearTimeout(t);
  }, [phone, saved]);

  const save = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (f.saving || problem || !n) return;
    f.setSaving(true);
    f.setErr(null);
    let profileSaved = false;
    try {
      if (f.changed.count) {
        savedProfile.current = await api.updateProfile(profile.slug, f.updateBody(savedProfile.current));
        f.markSaved();
        profileSaved = true;
        onSaved(savedProfile.current);
      }
      if (changedStarter) {
        try {
          await team.saveDefault(changedCore ? core : undefined, changedLocal ? local : undefined);
        } catch (err: any) {
          if (err.status === 409 || err.status === 404) {
            setPick(null);
            setCorePick(null);
          }
          await team.load();
          throw err;
        }
        setPick(null);
        setCorePick(null);
        onSaved(savedProfile.current, true);
      }
      setJustSaved(true);
    } catch (err: any) {
      f.setErr((profileSaved ? "Other board settings saved. " : "") + err.message);
    } finally {
      f.setSaving(false);
    }
  };

  const inUse = aisInUse(list, f);
  const summary: Record<SectionId, string> = {
    general: generalSummary(f.name, f.keepAwake, machine()),
    ai: aiSummary(starter ? `@${starter}` : AI_NAMES[f.boardAi], 1 + aiCards(list, f).length),
    tasks: "Teammates, models and effort",
    work: workSummary(f.shownWorkspace === "folder", f.folderTurns, f.setupCommand),
    checks: checksSummary(f.doneCheck, f.cap),
    tools: toolsSummary(f.artifacts, f.connectorMode, f.keepConnectors.length),
  };
  const note = f.err ?? (problem ? problemText(problem) : n ? unsavedText(n) : saved ? SAVED_NOTE : IDLE_NOTE);
  const tone = f.err ? " err" : problem ? " why" : n ? " dirty" : saved ? " saved" : "";
  const detail = phone && phoneOpen;
  const sec = SECTIONS.find((s) => s.id === active)!;
  // Phone: the Save bar only while something changed (or just saved, or failing to).
  const footShown = !phone || n > 0 || f.saving || !!f.err || saved;

  return (
    <Modal title={detail ? sec.name : "Board settings"} subtitle={<>{profile.name} · <span className="mono">{tildePath(profile.path)}</span></>}
      onClose={onClose} wide className="auto-modal bset-modal" bare={detail} focusDialog guard={dirty} guardKind="changes">
      <form className="bset-form" onSubmit={save}>
        <div className="bset-wrap">
          <nav ref={side} className="bset-side" aria-label="Settings sections" hidden={detail}>
            <p className="bset-side-intro">These settings are for this board only. Changes apply from the next run.</p>
            <div className="bset-list">
              {SECTIONS.map((s) => {
                const sel = !phone && active === s.id;
                return (
                  <button key={s.id} type="button" data-sec={s.id} className={`bset-item${sel ? " sel" : ""}`} aria-current={sel ? "true" : undefined} onClick={() => open(s.id)}>
                    <span className="bset-item-ic">{ICONS[s.id]}</span>
                    <span className="bset-item-main">
                      <span className="bset-item-name">{s.name}</span>
                      <span className="bset-item-sub">{summary[s.id]}</span>
                    </span>
                    {errSecs.has(s.id)
                      ? <span className="bset-mark err" role="img" aria-label="Needs a fix" title="Needs a fix" />
                      : changedSecs.has(s.id) && <span className="bset-mark" role="img" aria-label="Unsaved changes" title="Unsaved changes" />}
                    {phone && <ChevronRightIcon size={16} className="bset-chev" />}
                  </button>
                );
              })}
            </div>
          </nav>
          <div ref={main} className="bset-main" hidden={phone && !phoneOpen}>
            {phone && <PhoneBar title={sec.name} onBack={back} />}
            <div className="bset-pane" ref={pane}>
              {SECTIONS.map((s) => (
                <div key={s.id} className="bset-sec" hidden={s.id !== active}>
                  <h3 className="bset-sec-title">{s.name}</h3>
                  <p className="bset-sec-intro">{s.intro}</p>
                  {s.id === "general" && <GeneralSection f={f} ticketCount={ticketCount} onDelete={() => setConfirmDelete(true)} />}
                  {s.id === "ai" && <AiSection core={core} local={local} onCore={(name) => { f.setErr(null); setCorePick(name); }} starter={starter} onStarter={(name) => { f.setErr(null); setPick(name); }} f={f} team={team} onManageAccounts={() => ask.leave(onManageAccounts)} onOpenTeam={onOpenTeam && ((name) => ask.leave(() => onOpenTeam(name)))} />}
                  {s.id === "tasks" && <TasksGroup f={f} team={team} list={list} inUse={inUse} />}
                  {s.id === "work" && <WorkSection f={f} />}
                  {s.id === "checks" && <ChecksSection f={f} slug={profile.slug} shown={active === "checks" && (!phone || phoneOpen)} otherNames={orList(inUse.map((id) => AI_NAMES[id]))} />}
                  {s.id === "tools" && <ToolsSection f={f} />}
                </div>
              ))}
            </div>
          </div>
        </div>
        {footShown && (
          <div className="bset-foot">
            <span className={`bset-foot-note${tone}`} role="status">{note}</span>
            {!phone && <ModalCancel />}
            <button type="submit" className="btn primary" disabled={f.saving || !!problem || !n} title={problem ? problemText(problem) : undefined}>
              {f.saving ? "Saving…" : "Save"}
            </button>
          </div>
        )}
      </form>
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete board "${profile.name}"?`}
          confirmLabel="Delete board"
          busyLabel="Deleting…"
          onCancel={() => { setConfirmDelete(false); setDeleteName(""); }}
          onConfirm={async () => { await api.deleteProfile(profile.slug); onDeleted(); }}
          confirmDisabled={deleteName.trim() !== profile.name.trim()}
        >
          <p>
            Removes {ticketCount === null ? "all" : ticketCount} ticket{ticketCount === 1 ? "" : "s"} with their comments and transcripts
            from <code>~/.claude-kanban</code>. This cannot be undone.
          </p>
          <p className="muted">Your folder <code>{profile.path}</code>, its version history and your Claude Code chats are not touched.</p>
          <label className="confirm-type">
            <span>Type <b>{profile.name}</b> to delete it</span>
            <input value={deleteName} onChange={(e) => setDeleteName(e.target.value)} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              aria-label={`Type ${profile.name} to confirm`} />
          </label>
        </ConfirmDialog>
      )}
      {ask.dialog}
    </Modal>
  );
}
