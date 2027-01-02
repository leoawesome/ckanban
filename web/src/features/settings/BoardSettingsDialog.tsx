// Board settings (the page of one board) and Team's Defaults (who does what, for all boards or one) are two forms over the
// same saved settings, with one Save each. Board settings has one row about teammates that opens Team.
import { usePageScroll } from "./pageScroll";
import { Select } from "../../components/Select";
import { useEffect, useRef, useState } from "react";
import { api, type BoardWork, type Profile } from "../../lib/api";
import { useKeepFocusVisible } from "../../hooks/useKeepFocusVisible";
import { tildePath } from "../../app/appState";
import { useProviders } from "../../hooks/useProviders";
import { usePhone } from "../../hooks/usePhone";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { Modal, ModalCancel } from "../../components/Modal";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { AiSection, aisInUse } from "./AiSection";
import { BoardAiGroups, backupAi } from "./BoardAiGroups";
import { DeleteGroup, GeneralSection } from "./GeneralSection";
import { CopySection, WorkSection } from "./WorkSection";
import { ChecksSection } from "./ChecksSection";
import { TasksGroup, useBoardTeammates } from "./TasksGroup";
import { useBoardForm } from "./useBoardForm";
import { Fold, Group } from "./settingsParts";
import { TeamRow } from "./WhoRows";
import { botNames } from "../../hooks/botNames";
import { ChatPageGroup } from "./ChatPageGroup";
import { deleteQuestion, FOLDER_NOTE, folderRefusal, foldsHold, problemText, SAVED_NOTE, SAVED_SHOW_MS, teamLine, unsavedText, workLine } from "./boardSettingsText";

type Defaults = Awaited<ReturnType<typeof api.teamDefaults>>;
type BoardProps = {
  profile: Profile;
  onDirty?: (dirty: boolean) => void;
  onClose: () => void;
  /** Saved: the window stays open and says so; the board reloads its list of boards. */
  onSaved: (p: Profile, starterChanged?: boolean) => void;
  onDeleted: () => void;
  /** Open Team's Defaults on this board. */
  onOpenTeam?: () => void;
};

export function BoardSettingsDialog(props: BoardProps) {
  return <SettingsPage {...props} />;
}

/** `scope`: the board whose own choices show; "" is all boards. */
export function TeamDefaults({ slug, scope, onScope: setScope, reload, onDirty, openAccounts, onAddTeammate }: {
  slug: string; scope: string; onScope: (scope: string) => void; reload: () => void; onDirty: (v: boolean) => void;
  /** Starts at Claude's row with its accounts open. */
  openAccounts?: boolean;
  onAddTeammate?: () => void;
}) {
  const [boards, setBoards] = useState<Profile[]>([]);
  const [dirty, setDirty] = useState(false);
  const [boardError, setBoardError] = useState("");
  const ask = useDiscardAsk(dirty);
  useEffect(() => { api.profiles().then(setBoards).catch(e => setBoardError(e.message)); }, []);
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty, onDirty]);
  return <>
    <div className="bset-scope">
      <span className="bset-row-text"><b>Settings for</b>
        <small className="bset-row-help">{scope ? "A choice that says Same as all boards follows changes made for all boards." : "Every board uses these unless it has its own."}</small></span>
      <Select ariaLabel="Settings for" value={scope} onChange={v => ask.leave(() => { setDirty(false); setScope(v); })}
        options={[{ value: slug, label: "This board" }, { value: "", label: "All boards" },
          ...boards.filter(p => p.slug !== slug).map(p => ({ value: p.slug, label: p.name }))]} />
    </div>
    {boardError && <p role="alert">{boardError}</p>}
    <SettingsPage key={scope} slug={scope || slug} shared={!scope} onDirty={setDirty} reload={reload} openAccounts={openAccounts} onAddTeammate={onAddTeammate} />
    {ask.dialog}
  </>;
}

type TeamProps = { slug: string; shared: boolean; openAccounts?: boolean; onAddTeammate?: () => void; onDirty: (v: boolean) => void; reload: () => void };

function SettingsPage(props: BoardProps | TeamProps) {
  const slug = "slug" in props ? props.slug : props.profile.slug;
  const [data, setData] = useState<Defaults>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    api.teamDefaults(slug).then(d => { if (live) setData(d); }, e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [slug]);
  const content = data && data.board.slug === slug ? <Editor data={data} page={props} /> : <p role="status">{error || "Loading settings…"}</p>;
  if ("slug" in props || props.onDirty) return content;
  if (!data) return <Modal title="Board settings" onClose={props.onClose}>{content}</Modal>;
  return content;
}

function Editor({ data, page }: { data: Defaults; page: BoardProps | TeamProps }) {
  const embedded = "slug" in page;
  const shared = embedded && page.shared;
  const board = data.board;
  const profile: Profile = shared ? { name: board.name, slug: board.slug, path: board.path, ...data.shared } as Profile : board;
  const onSaved = embedded ? page.reload : page.onSaved;
  const [small, setSmall] = useState((shared ? data.small : board.teammateJobs?.small) ?? "");
  const [savedSmall, setSavedSmall] = useState(small);
  const changedSmall = small !== savedSmall;
  const f = useBoardForm(profile, shared ? null : data.shared.taskModels);
  const phone = usePhone();
  const list = useProviders();
  const [justSaved, setJustSaved] = useState(false);
  const [ticketCount, setTicketCount] = useState<number | null>(null);
  const [atWork, setAtWork] = useState<BoardWork[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteName, setDeleteName] = useState("");
  /** The Chat page's chats live on this board. */
  const [chatsHere, setChatsHere] = useState(false);
  // The board as last saved: the "only when changed" fields (done check, big-change lines) compare against it. The
  // profile prop only catches up once the board reloads its list, so a second save soon after would use stale values.
  const savedProfile = useRef(profile);
  const savedFields = useRef(f.updateBody(profile));
  const team = useBoardTeammates(profile.slug);
  const [pick, setPick] = useState<string | null>(null);
  const [corePick, setCorePick] = useState<string | null>(null);
  const savedCore = team.list?.coreAgent ?? "";
  const core = corePick ?? savedCore;
  const savedLocal = core ? team.list?.boardOverride ?? "" : team.list?.default ?? "";
  const local = pick ?? savedLocal;
  const starter = shared ? core : local || core;
  const changedCore = core !== savedCore;
  const changedLocal = local !== savedLocal;
  const changedStarter = shared ? changedCore : changedLocal;
  const dirty = f.saving || f.dirty || changedStarter;
  const onDirty = page.onDirty;
  useEffect(() => () => onDirty?.(false), [onDirty]);
  useEffect(() => { onDirty?.(dirty || changedSmall); }, [dirty, changedSmall, onDirty]);
  useEffect(() => {
    if (!embedded) api.ticketCount(profile.slug).then((n) => setTicketCount(n.total)).catch(() => {});
  }, [profile.slug, embedded]);
  const n = f.changed.count + Number(changedStarter) + Number(changedSmall);
  const problem = embedded ? undefined : f.problems[0];
  const saved = justSaved && n === 0;
  useEffect(() => { if (n > 0) setJustSaved(false); }, [n]);
  // A save error is about the values as sent: it goes once the form changes, so "Fix … in <section>" shows again.
  useEffect(() => { if (f.dirty) f.setErr(null); }, [f.formKey]);
  // The Save bar shows "Saved…" for a moment after a save, then hides (it shows only while there is something to say).
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setJustSaved(false), SAVED_SHOW_MS);
    return () => clearTimeout(t);
  }, [saved]);

  const save = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (f.saving || problem || !n) return;
    f.setSaving(true);
    f.setErr(null);
    const savedGroups: string[] = [];
    let saving = embedded ? "Models and tasks" : "Board settings";
    try {
      if (f.changed.count) {
        // A board and Team can be open together. Do not resubmit untouched
        // model fields or task assignments with a folder or limits edit.
        const body = f.updateBody(savedProfile.current);
        const patch = Object.fromEntries(Object.entries(body).filter(([key, value]) => {
          const pick = /^(model|effort|taskModels|.*Model|.*Effort)$/.test(key);
          if (!pick && embedded) return false;
          return JSON.stringify(value) !== JSON.stringify(savedFields.current[key as keyof Profile]);
        }));
        if ("taskModels" in patch) patch.expectedTaskModels = savedFields.current.taskModels ?? null;
        const result = shared ? await api.saveTeamDefaults(profile.slug, patch)
          : await api.updateProfile(profile.slug, patch);
        if (!shared) savedProfile.current = result as Profile;
        // The server can merge edits by other people. Show the merged rows
        // and compare the next edit against exactly what is now visible.
        savedFields.current = { ...body, taskModels: result.taskModels ?? null, ...(shared ? {} : { path: (result as Profile).path }) };
        f.markSaved(result.taskModels ?? {}, shared ? undefined : (result as Profile).path);
        savedGroups.push(saving);
        onSaved(savedProfile.current);
      }
      if (changedSmall) {
        saving = "Small jobs";
        await api.smallDefault(profile.slug, small, shared);
        setSavedSmall(small);
        savedGroups.push(saving);
        onSaved(savedProfile.current);
      }
      if (changedStarter) {
        saving = "Default teammate";
        try {
          await team.saveDefault(changedCore ? core : undefined, !shared && changedLocal ? local : undefined);
        } catch (err: any) {
          // Refresh the revision for retry without replacing the user's draft.
          if (err.status === 409 || err.status === 404) await team.load();
          throw err;
        }
        setPick(null);
        setCorePick(null);
        onSaved(savedProfile.current, true);
      }
      setJustSaved(true);
    } catch (err: any) {
      const folder = embedded ? null : folderRefusal(err.message);
      f.setPathErr(folder);
      if (folder) return f.setErr(FOLDER_NOTE);
      const saved = savedGroups.map(group => `${group} saved. `).join("");
      f.setErr(`${saved}${saving} could not be saved. ${err.message}`);
    } finally {
      f.setSaving(false);
    }
  };

  const inUse = aisInUse(list, f);
  const note = f.err ?? (problem ? problemText(problem) : n ? unsavedText(n) : saved ? SAVED_NOTE : "");
  const tone = f.err ? " err" : problem ? " why" : n ? " dirty" : saved ? " saved" : "";
  const footShown = n > 0 || f.saving || !!f.err || saved;
  const pane = useRef<HTMLDivElement>(null);
  useKeepFocusVisible(pane, footShown);
  usePageScroll(pane, embedded ? null : board.slug);
  const scopedTeam = shared && team.list ? { ...team, list: { ...team.list, default: core, teammates: team.list.teammates.filter(m => m.shared) } } : team;
  const holds = foldsHold({ ...f, copyFiles: f.newFile.trim() ? [...f.copyFiles, f.newFile] : f.copyFiles,
    huddleProvider: f.helperAis.huddleProvider, helperProvider: backupAi(team.list) ? f.helperAis.helperProvider : null });
  const starts = team.list?.default ?? "";
  const line = teamLine(starts ? `@${botNames(team.list)(starts)}` : null, savedCore ? !!team.list?.boardOverride : !!starts, {
    tasks: f.tasks, small: !!board.teammateJobs?.small,
    models: !!f.model || !!f.effort || Object.values(f.aiDefaults).some((v) => !!v.model || !!v.effort),
  });
  const form = (
      <form className="bset-form" onSubmit={save}>
        <div ref={pane} className="bset-pane" {...(f.saving ? { inert: "" } : {})}>
          <div className="bset-content">
            {!embedded ? <>
              <GeneralSection f={f} />
              <WorkSection f={f} />
              <Group title="Team">
                <TeamRow line={team.list ? line : { who: team.failed ? "Couldn't load the teammates." : "Loading…", also: null }}
                  mate={team.list?.teammates.find((m) => m.name === starts) ?? null} problem={team.list?.defaultProblem} onChange={page.onOpenTeam} />
              </Group>
              <Fold title="Getting each copy ready" inside="Files to copy, setup command, cleanup command" holds={holds.copy}>
                <CopySection f={f} />
              </Fold>
              <Fold title="Checks and limits" inside="Done check, big changes, stalled runs, long chats, Ultracode, meetings" holds={holds.checks}
                error={f.problems.find((p) => p.section === "checks")?.text}>
                <ChecksSection f={f} slug={profile.slug} />
                <BoardAiGroups f={f} mates={team.list} />
              </Fold>
              <DeleteGroup ticketCount={ticketCount} onDelete={() => { setAtWork([]); setConfirmDelete(true); api.boardWork(profile.slug).then(setAtWork).catch(() => {});
                api.chatPage().then((c) => setChatsHere(c?.on === true && c.home === profile.slug), () => {}); }} />
            </> : <>
            <h3 className="sr-only">{shared ? "Settings for all boards" : `Settings for ${board.name}`}</h3>
            <AiSection shared={shared} defaults={data.shared} small={small} setSmall={setSmall} sharedSmall={data.small}
              core={core} local={local} onCore={setCorePick} starter={starter} onStarter={setPick} f={f} team={scopedTeam} mates={team.list?.teammates ?? null} slug={profile.slug} openAccounts={embedded && page.openAccounts} onAddTeammate={embedded ? page.onAddTeammate : undefined} />
            <TasksGroup f={f} team={scopedTeam} list={list} inUse={inUse} defaults={shared ? undefined : data.shared} />
            {shared && <ChatPageGroup />}
            </>}
          </div>
        </div>
        {footShown && (
          <div className="bset-foot">
            <span className={`bset-foot-note${tone}`} role="status">{note}</span>
            {!embedded && !onDirty && !phone && <ModalCancel />}
            <button type="submit" className="btn primary" disabled={f.saving || !!problem || !n} title={problem ? problemText(problem) : undefined}>
              {f.saving ? "Saving…" : "Save"}
            </button>
          </div>
        )}
      </form>
  );
  if (embedded) return form;
  const content = <>{form}
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete board "${profile.name}"?`}
          confirmLabel="Delete board"
          busyLabel="Deleting…"
          onCancel={() => { setConfirmDelete(false); setDeleteName(""); }}
          onConfirm={async () => {
            try {
              // `force` only for what the window said: work that started since is refused, then shown for a second press.
              await api.deleteProfile(profile.slug, !!workLine(atWork));
            } catch (e) {
              await api.boardWork(profile.slug).then(setAtWork).catch(() => {});
              throw e;
            }
            page.onDeleted();
          }}
          confirmDisabled={deleteName.trim() !== profile.name.trim()}
        >
          <p>{deleteQuestion(ticketCount)}</p>
          <div role="status">{workLine(atWork) && <p><b>{workLine(atWork)}</b></p>}</div>
          {chatsHere && <p><b>The chats of the Chat page live on this board and are deleted with it.</b></p>}
          <p className="muted">Your folder <code>{profile.path}</code>, its version history and your Claude Code chats are not touched.</p>
          <label className="confirm-type">
            <span>Type <b>{profile.name}</b> to delete it</span>
            <input value={deleteName} onChange={(e) => setDeleteName(e.target.value)} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              aria-label={`Type ${profile.name} to confirm`} />
          </label>
        </ConfirmDialog>
      )}
  </>;
  if (onDirty) return content;
  return (
    <Modal title="Board settings" subtitle={<>{profile.name} · <span className="mono">{tildePath(profile.path)}</span></>}
      onClose={page.onClose} wide className="auto-modal bset-modal" focusDialog guard={dirty || changedSmall} guardKind="changes">
      {content}
    </Modal>
  );
}
