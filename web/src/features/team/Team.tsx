import { TeamDefaults } from "../settings/BoardSettingsDialog";
import { BotEditor, BotProfile } from "./BotProfile";
// The Team tab: three tabs, Teammates, Squads and Memory. Teammates is one list (TeammateList.tsx) and a teammate's page
// (TeammatePage.tsx) side by side on a desktop, the list then the page on a phone or in a narrow panel. Every change
// goes through a sheet (TeamSheets.tsx, MemoryTab.tsx, RunsOnSheet.tsx). Squads lists who is invited to a meeting and
// the past meetings under them; Memory is what every teammate knows, what only one knows, and the recent changes.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, subscribe, type Huddle, type HuddlePreset, type HuddleTemplate, type LearnedView, type Level, type SquadCardRef, type SquadDraft, type TeamUsage, type Teammate, type TeammateGallery, type TeammateJob } from "../../lib/api";
import { useAvatar, useSavedAvatars } from "../avatar/AvatarFace";
import type { FaceMood } from "../avatar/avatarLook";
import { FaceWithAi } from "../avatar/AiBadge";
import { TeamSquads } from "../huddle/HuddleTemplates";
import { HuddleList } from "../huddle/HuddleList";
import { liveHuddleCount, useAllHuddles, type MeetingHistory } from "../huddle/huddle";
import { PhoneBar } from "../schedules/AutomationsDialog";
import { LoadState } from "../../components/formParts";
import { PlusIcon } from "../../components/icons";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { useBackEntry } from "../../app/backEntry";
import { usePhone } from "../../hooks/usePhone";
import { useProviders } from "../../hooks/useProviders";
import { useTeammates } from "../../hooks/useTeammates";
import { toast } from "../../components/toast";
import { CloseUpDesk } from "../desk/CloseUpDesk";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { AddTeammate } from "../joining/AddTeammate";
import { GetAi, aiHere } from "../joining/GetAi";
import { SOFTWARE } from "../joining/joinText";
import { PROVIDERS, type ProviderId } from "../../lib/models";
import { TeammateEditor, draftFromProposal, type EditorDraft } from "./TeammateEditor";
import { RunsOnSheet } from "./RunsOnSheet";
import type { TeammateEditRequest } from "./teammateText";
import { TeammateList } from "./TeammateList";
import { TeammatePage } from "./TeammatePage";
import { DeleteSheet, EditSheet, JobSheet } from "./TeamSheets";
import { MemorySheet, MemoryTab, useMemory } from "./MemoryTab";
import { nobodyCanWork, plural, teamOrder } from "./teamPageText";

const VIEW_KEY = "ckanban.team.view";
/** Below this width the Team panel shows the list, then one teammate (as on a phone). */
const STACK_BELOW = 760;
/** The list is read again this often while the tab is shown (where everyone is: a cheap read from memory). */
const LIST_EVERY_MS = 20_000;

type View = "defaults" | "teammates" | "squads" | "memory";
/** Today's tab from what an older version saved (five segments then). */
const viewOf = (v: string | null): View => v === "defaults" ? "defaults" : (v === "templates" || v === "huddles" || v === "squads" ? "squads" : v === "notes" || v === "learned" || v === "memory" ? "memory" : "teammates");

/** What Start huddle opens: a roster with one teammate, or a squad (`template`: its name). */
export type HuddleSeed = { preset: string } | { template: string };

export type UsageMap = Record<string, TeamUsage>;

/**
 * What the Team tab is asked to show: Who joins next?, the editor filled in (a proposal's Edit first), a teammate, the
 * past meetings, the memory, the squads, or the squad editor filled in (a squad card's Edit first, "Save as squad…").
 */
export type TeamRequest = { action: "new" } | ({ action: "edit" } & TeammateEditRequest) | { action: "open"; name: string } | { action: "huddles" } | { action: "learned" }
  | { action: "squads" } | { action: "squad"; draft: SquadDraft; card?: SquadCardRef };

/**
 * A teammate's (or an AI's: "claude") face, as saved in the avatar editor or its default. `ai`: the AI it runs on, drawn
 * as a badge at the bottom left with that AI's current look (none when left out). `size` wins over `big` (36, else 22).
 * `mood` "paused" greys it with a clock. Decorative: say the AI and the state in words next to it.
 */
export function TeammateAvatar({ name, big, size, ai, mood, live }: { name: string; big?: boolean; size?: number; ai?: string | null; mood?: FaceMood; live?: boolean }) {
  return <FaceWithAi look={useAvatar(name)} ai={ai} mood={mood} size={size ?? (big ? 36 : 22)} live={live} className="tm-face" />;
}

type Sheet =
  | { kind: "edit"; slug: string; mate: Teammate; lost?: boolean; rename?: { name: string; target?: string } } | { kind: "job"; job: TeammateJob } | { kind: "learned"; name: string }
  | { kind: "delete" | "runs"; id: number; slug: string; mate: Teammate; roster: Teammate[]; invalid?: boolean; saving?: boolean };

export function TeamTab({ onDirty, slug, boardName, active, openTicket, request, onStartHuddle, onOpenHuddle, onOpenTicket, huddles = [], meetingHistory }: {
  slug: string;
  boardName: string;
  /** The tab is visible: lists refresh each time it is shown again. */
  active: boolean;
  /** The ticket open in the drawer: Start a meeting goes there (else to a new ticket in Planning). */
  openTicket: { id: string; title: string } | null;
  /** `n` changes for each request. */
  request?: (TeamRequest & { n: number }) | null;
  onStartHuddle: (seed: HuddleSeed) => void;
  /** Open a ticket's Huddle tab (a meeting on this board). */
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
  /** Open a ticket (a desk, where a lesson came from). */
  onOpenTicket?: (id: string) => void;
  /** The board's huddles (kept live by the App), for the past meetings. */
  huddles?: Huddle[];
  onDirty?: (v: boolean) => void;
  meetingHistory?: MeetingHistory;
}) {
  const [view, setView] = useState<View>(() => {
    try { return viewOf(localStorage.getItem(VIEW_KEY)); } catch { return "teammates"; }
  });
  useEffect(() => { try { localStorage.setItem(VIEW_KEY, view); } catch {} }, [view]);
  const { mates: team, reload, error: ownersError, retry: retryOwners } = useTeammates(active ? slug : null);
  const mates = useMemo(() => teamOrder(team?.teammates ?? []), [team]);
  const [presets, setPresets] = useState<HuddlePreset[] | null>(null);
  const [templates, setTemplates] = useState<HuddleTemplate[] | null>(null);
  const [usage, setUsage] = useState<{ teammates: UsageMap; templates: UsageMap } | null>(null);
  const [gallery, setGallery] = useState<TeammateGallery | null>(null);
  const memory = useMemory(slug, undefined, active);
  const [learned, setLearned] = useState<LearnedView | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [adding, setAdding] = useState(false);
  /** A proposal's "Edit first": the full editor in the page's place. */
  const [proposal, setProposal] = useState<{ draft: EditorDraft; isNew: boolean; scope: Level; card?: TeammateEditRequest["card"] } | null>(null);
  const [proposalDirty, setProposalDirty] = useState(false);
  const [defaultsDirty, setDefaultsDirty] = useState(false);
  useEffect(() => {
    onDirty?.(defaultsDirty || (!!proposal && proposalDirty));
    return () => onDirty?.(false);
  }, [onDirty, defaultsDirty, proposal, proposalDirty]);
  const ask = useDiscardAsk(defaultsDirty || (!!proposal && proposalDirty));
  const [newSquad, setNewSquad] = useState(0);
  const [squadEdit, setSquadEdit] = useState<{ draft: SquadDraft; card?: SquadCardRef; n: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const phone = usePhone();
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [listBoard, setListBoard] = useState(slug);
  if (listBoard !== slug) {
    setListBoard(slug);
    setSelected(null);
    setPhoneOpen(false);
  }
  // A narrow Team panel (a side panel on a desktop) works like the phone: the list, then the teammate on its own.
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (!root) return;
    const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width < STACK_BELOW));
    ro.observe(root);
    return () => ro.disconnect();
  }, [root]);
  const stacked = phone || narrow;
  const fail = (e: unknown) => setErr((e as Error).message);

  const loadPresets = () => api.huddlePresets(slug).then(setPresets).catch(fail);
  const loadTemplates = () => api.huddleTemplates(slug).then(setTemplates).catch(fail);
  const loadGallery = () => api.teammateGallery(slug).then(setGallery).catch(fail);
  const loadMemory = memory.load;
  const loadLearned = () => api.learned(slug).then(setLearned).catch(fail);
  const reloadMates = async () => { await reload(); setRefresh((n) => n + 1); };
  useEffect(() => {
    if (!active) return;
    loadPresets();
    loadGallery();
    loadTemplates();
    api.teamUsage().then(setUsage).catch(() => setUsage((u) => u ?? { teammates: {}, templates: {} }));
    // Where everyone is changes with the work on the board: read the list again now and then while it is shown.
    const t = setInterval(() => { if (document.visibilityState === "visible") void reload(); }, LIST_EVERY_MS);
    return () => clearInterval(t);
  }, [slug, active]);
  useEffect(() => {
    if (!active) return;
    loadLearned();
    return subscribe((e) => {
      if (e.type === "learned.updated" && (e.profile === slug || e.profile === null)) { loadLearned(); loadMemory(); }
    });
  }, [slug, active]);
  // Opening Memory counts the recent changes as seen (the Team button's "new" goes away).
  useEffect(() => {
    if (active && view === "memory" && learned?.newCount) api.learnedSeen(slug).then(setLearned).catch(() => {});
  }, [slug, active, view, learned?.newCount]);

  const openMate = (name: string) => { setView("teammates"); setProposal(null); setSelected(name); setPhoneOpen(true); };
  const addTeammate = () => ask.leave(() => { setErr(null); setAdding(true); });
  const back = () => ask.leave(() => { setSheet(s => s?.kind === "delete" || s?.kind === "runs" ? null : s); setProposal(null); setProposalDirty(false); setPhoneOpen(false); });
  useBackEntry(stacked && phoneOpen && view === "teammates", back);
  useEffect(() => {
    if (!request) return;
    setErr(null);
    if (request.action === "new") return addTeammate();
    if (request.action === "huddles") { setView("squads"); setTimeout(() => document.getElementById(`tp-meetings-${slug}`)?.scrollIntoView({ block: "start" }), 50); return; }
    if (request.action === "learned") return setView("memory");
    if (request.action === "squads" || request.action === "squad") {
      setView("squads");
      if (request.action === "squad") setSquadEdit({ draft: request.draft, card: request.card, n: request.n });
      loadTemplates();
      return;
    }
    if (request.action === "edit") {
      setView("teammates");
      setPhoneOpen(true);
      setProposalDirty(false);
      const fallback = { provider: gallery?.default.provider ?? "claude", model: gallery?.default.model ?? null, effort: gallery?.default.effort ?? null } as const;
      return setProposal({ draft: draftFromProposal(request.draft, fallback), isNew: request.isNew, scope: request.scope, card: request.card });
    }
    openMate(request.name);
    void reload();
  }, [request?.n]);

  const cur: Teammate | null = mates.find((m) => m.name === selected) ?? (stacked ? null : mates[0] ?? null);
  const action = sheet?.kind === "runs" || sheet?.kind === "delete" ? sheet : null;
  const edit = sheet?.kind === "edit" ? sheet : null;
  // A replacement with the same handle must never revive an invalidated draft.
  if (edit && !edit.lost) {
    const original = mates.find(m => m.name === edit.mate.name);
    const renamed = edit.rename && mates.find(m => m.name === edit.rename?.name);
    // The list may beat the rename receipt. Only the server receipt authorizes
    // continuing at the new name. An older list may still show the original.
    const matches = renamed ? !edit.rename?.target || renamed.editTarget === edit.rename.target
      : original && original.scope === edit.mate.scope && !!original.shared === !!edit.mate.shared
        && original.version === edit.mate.version && original.editTarget === edit.mate.editTarget;
    if (edit.slug !== slug || (team && !matches)) setSheet({ ...edit, lost: true });
  }
  // Only recover a name we have actually shown. Newly saved names may still be loading.
  const previous = useRef<{ slug: string; name: string } | null>(null);
  const [recovering, setRecovering] = useState(false);
  const recoverSelection = () => {
    previous.current = null;
    setSelected(stacked ? null : cur?.name ?? null);
    setPhoneOpen(false);
    setRecovering(true);
  };
  useLayoutEffect(() => {
    if (!team || proposal || view !== "teammates" || edit || action) return;
    const last = previous.current;
    if (last?.slug === slug && (!selected || selected === last.name) && !mates.some(m => m.name === last.name)) {
      recoverSelection();
    } else {
      previous.current = cur ? { slug, name: cur.name } : null;
    }
  }, [team, proposal, view, edit, action, cur, slug, selected, mates, stacked]);
  // Run after the dialog has returned focus to its opener, which may also have disappeared.
  useEffect(() => {
    if (!recovering) return;
    setRecovering(false);
    if (!active || sheet || !root || (document.activeElement !== document.body && !root.contains(document.activeElement))) return;
    if (stacked && document.activeElement?.closest(".tp-list")) return;
    const row = !stacked && root.querySelector<HTMLElement>(".tp-rows [aria-current]");
    if (row) row.focus();
    else {
      const fallback = root.querySelector<HTMLElement>(".tp-find input")
        ?? root.querySelector<HTMLElement>(".tp-rows button, .tp-empty button")
        ?? root.querySelector<HTMLElement>(".tp-top button");
      fallback?.focus({ preventScroll: true });
    }
  }, [recovering, active, root, sheet, stacked]);
  const pick = (name: string) => ask.leave(() => { setSelected(name); setProposal(null); setProposalDirty(false); setErr(null); setPhoneOpen(true); });
  const liveCount = liveHuddleCount(huddles);
  useAllHuddles(view === "squads" && active, meetingHistory?.load);
  const startHint = openTicket ? `Starts on the open ticket “${openTicket.title}”.` : "No ticket open: a new one is made in Planning.";

  const makeDefault = async (m: Teammate, inherit = false) => {
    if (!team) return;
    setErr(null);
    try {
      const saved = await api.setDefaultTeammate(slug, m.name, inherit ? "inherit" : "board", team);
      await reloadMates();
      toast(`@${mates.find(row => row.name === saved.default)?.handle ?? saved.default} starts at every new desk now`, { tone: "ok" });
    } catch (e) {
      await reloadMates();
      toast((e as Error).message, { tone: "error" });
    }
  };
  // Keep the original detail through list fallback. Invalidation sticks even if the row returns.
  const nextAction = useRef(0);
  const current = useRef(action);
  useLayoutEffect(() => {
    current.current = action;
    return () => { current.current = null; };
  }, [action]);
  const sameRow = (a: Teammate, b: Teammate | null) => a.name === b?.name && a.scope === b.scope
    && !!a.shared === !!b.shared && a.version === b.version;
  if (action) {
    if (!active || view !== "teammates" || proposal || adding || (action.slug !== slug && (action.kind === "delete" || action.saving))) {
      setSheet(null);
    } else if (!action.invalid && (action.slug !== slug || !sameRow(action.mate, cur) || (action.kind === "delete" &&
      (mates.length !== action.roster.length || action.roster.some((m, i) => !sameRow(m, mates[i]) || m.isDefault !== mates[i].isDefault))))) {
      setSheet({ ...action, invalid: true, saving: false });
    }
  }
  const startAction = (kind: "delete" | "runs", mate: Teammate) => {
    setErr(null);
    setSheet({ kind, mate, slug, roster: mates, id: ++nextAction.current });
  };
  const deleted = (d: { id: string; name: string }) => {
    if (!action) return;
    // A list refresh may invalidate this sheet before the receipt arrives.
    if (current.current?.id === action.id) {
      setSheet(null);
      setSelected(null);
      setPhoneOpen(false);
      void reloadMates();
      loadPresets();
      loadTemplates();
    }
    // Identical strings are deduplicated by the toaster. Each receipt has its own Undo.
    toast(<>@{d.name} was deleted from {boardName}</>, {
      // Under the 10 s after which the work at its desks goes on with whoever took them.
      ms: 8000,
      action: { label: "Undo", run: () => { void api.undoDeleteTeammate(action.slug, d.id).then(() => { void reload(); }, (e) => toast((e as Error).message, { tone: "error" })); } },
    });
  };

  const bots = team?.coreRevision != null || !!team?.legacyOwners || mates.some(m => m.botId);
  const tabs = (
    <div className="tp-tabs" role="tablist" aria-label="Team">
      {([["teammates", "Teammates"], ["defaults", "Defaults"], ["squads", "Squads"], ["memory", "Memory"]] as const).map(([id, label]) => (
        <button key={id} type="button" role="tab" aria-selected={view === id} onClick={() => ask.leave(() => { setView(id); setErr(null); setProposal(null); setPhoneOpen(false); })}>
          {bots && id === "teammates" ? "Your bots" : label}
          {id === "squads" && liveCount > 0 && <span className="tab-count ok">{liveCount} live</span>}
          {id === "memory" && !!learned?.newCount && <span className="tab-count">{learned.newCount} new</span>}
        </button>
      ))}
    </div>
  );
  const showPage = view === "teammates" && stacked && phoneOpen;
  const nobody = !bots && team && nobodyCanWork(team.teammates);

  return (
    <div className="team tp" ref={setRoot}>
      {!showPage && (
        <div className={`tp-top${stacked ? " stacked" : ""}`}>
          {phone ? <div className="tp-top-row"><b className="tp-name">Team</b><button type="button" className="icon-btn tp-add" onClick={addTeammate} aria-label={bots ? "Add bot" : "Add a teammate"}><PlusIcon size={20} /></button></div>
            : null}
          {stacked && !phone ? <div className="tp-top-row">{tabs}<button type="button" className="icon-btn tp-add" onClick={addTeammate} aria-label={bots ? "Add bot" : "Add a teammate"}><PlusIcon size={20} /></button></div> : tabs}
          {!stacked && <><span className="spacer" />{err && <span className="team-err" role="alert" title={err}>{err}</span>}<button type="button" className="btn primary" onClick={addTeammate}>{bots ? "Add bot" : "Add a teammate"}</button></>}
        </div>
      )}
      {stacked && err && !showPage && <p className="team-err tp-pad-s" role="alert">{err}</p>}

      {view === "defaults" && <TeamDefaults key={slug} slug={slug} reload={reload} onDirty={setDefaultsDirty} />}
      {view === "teammates" && (
        team === null ? <LoadState error={null} onRetry={() => void reload()} rows={4} className="tm-loading" />
        : nobody ? <NobodyCanWork count={team.teammates.length} gallery={gallery} onRetry={async () => { await reloadMates(); await loadGallery(); }} />
        : !mates.length ? (
          <div className="tp-empty">
            <CloseUpDesk mate={null} height={176} plate={<span className="tp-muted">Nobody here yet</span>} />
            <div className="tp-pad"><p className="tp-muted">No teammates on this board yet.</p><button type="button" className="btn primary" onClick={addTeammate}>{bots ? "Add bot" : "Add a teammate"}</button></div>
          </div>
        ) : (
          <div className={`tp-team${stacked ? " stacked" : ""}`}>
            <TeammateList key={slug} mates={mates} hidden={showPage} editing={!!edit} selected={proposal ? null : cur?.name ?? null}
              onPick={pick} onAdd={addTeammate} />
            {(!stacked || showPage) && (
              <div className="tp-side">
                {stacked && <PhoneBar title="Team" onBack={back} />}
                {proposal ? (
                  <TeammateEditor key={proposal.isNew ? "new" : proposal.draft.name} slug={slug} boardName={boardName} initial={proposal.draft} isNew={proposal.isNew}
                    scope={proposal.scope} ais={gallery?.ais ?? null} current={presets?.find((p) => p.name === proposal.draft.name) ?? null} taken={mates.map((p) => p.name)}
                    saveLabel={(d) => (proposal.isNew ? (d.name ? `Add @${d.name}` : "Add teammate") : "Save")} onDirty={setProposalDirty}
                    onSaved={(p, scope) => {
                      if (proposal.card) api.answerTeammateCard(slug, proposal.card.ticketId, proposal.card.uuid, { state: "saved", name: p.name, scope }).catch(fail);
                      toast(proposal.isNew ? `Added @${p.name} to ${scope === "global" ? "all boards" : "this board"}` : `Saved @${p.name}`, { tone: "ok" });
                      setProposal(null);
                      setProposalDirty(false);
                      setSelected(p.name);
                      void reloadMates();
                      loadPresets();
                    }}>
                    <div className="tme-cancel"><button type="button" className="btn ghost small" onClick={() => ask.leave(() => { setProposal(null); setProposalDirty(false); })}>Cancel</button></div>
                  </TeammateEditor>
                ) : cur ? (
                  <TeammatePage profile={cur.botId ? <BotProfile key={slug + "/" + cur.botId} slug={slug} id={cur.botId} ais={gallery?.ais ?? null} refreshTeam={() => void reloadMates()} /> : null} key={cur.name} slug={slug} mate={cur} only={mates.length === 1} boardJobs={team.jobs ?? []} shared={memory.view?.lines.length ?? null}
                    usage={usage?.teammates[cur.name]} refresh={refresh}
                    actions={{
                      onEdit: () => setSheet({ kind: "edit", slug, mate: cur }),
                      onRunsOn: () => startAction("runs", cur),
                      onJob: (job) => setSheet({ kind: "job", job }),
                      onLearned: () => setSheet({ kind: "learned", name: cur.name }),
                      onShared: () => { setView("memory"); setPhoneOpen(false); },
                      onMakeDefault: () => void makeDefault(cur),
                      onInherit: team?.boardOverride === cur.name ? () => void makeDefault(cur, true) : undefined,
                      onDelete: () => startAction("delete", cur),
                      onOpenTicket, onOpenHuddle,
                      onStartMeeting: () => onStartHuddle({ preset: cur.name }),
                    }} />
                ) : null}
              </div>
            )}
          </div>
        )
      )}

      {view === "squads" && (
        <div className="tp-single">
          <TeamSquads slug={slug} squads={templates ?? []} loading={templates === null} filtered={false} presets={presets} usage={usage?.templates ?? null}
            startHint={startHint} newRequest={newSquad} editRequest={squadEdit} onChanged={() => { loadTemplates(); loadPresets(); }} onError={setErr}
            onStart={(name) => onStartHuddle({ template: name })} />
          <section id={`tp-meetings-${slug}`} className="tp-meetings" aria-label="Meetings">
            <h4 className="tp-h">Meetings{liveCount > 0 && <span className="tab-count ok">{liveCount} live</span>}</h4>
            <HuddleList huddles={huddles} history={meetingHistory} onOpen={onOpenHuddle} />
          </section>
        </div>
      )}

      {view === "memory" && (
        <div className="tp-single">
          <MemoryTab key={slug} slug={slug} mates={team ? mates : null} ownersError={ownersError} retryOwners={retryOwners} memory={memory} learned={learned} onChanged={() => { loadMemory(); void reload(); }} onLearnedChanged={() => { loadLearned(); loadMemory(); }}
            onOpenTicket={onOpenTicket} onOpenHuddle={onOpenHuddle} onError={setErr} />
        </div>
      )}

      {ask.dialog}
      {adding && bots && <BotEditor key={slug} slug={slug} ais={gallery?.ais ?? null} onClose={() => setAdding(false)}
        saved={(id) => { setAdding(false); void reloadMates(); loadGallery(); openMate(id); }} />}
      {adding && team && !bots && (
        <AddTeammate slug={slug} onClose={() => setAdding(false)} onJoined={(name) => { void reloadMates(); loadPresets(); loadGallery(); if (name) { setAdding(false); openMate(name); } }}
          onOpen={(name) => { setAdding(false); openMate(name); }} />
      )}
      {edit && (
        <EditSheet slug={edit.slug} mate={edit.mate} stacked={stacked}
          rename={edit.rename} onRename={(rename) => {
            setSheet(s => s?.kind === "edit" && s.mate === edit.mate ? { ...s, rename } : s);
            if (rename?.target) { setSelected(rename.name); void reload(); }
          }}
          unavailable={edit.lost ? "This teammate changed or was removed. You can copy your changes, but you can’t save them."
            : !edit.mate.editTarget ? "Update the board and reopen Edit before saving. You can copy your changes here."
            : !team ? "Wait for the teammate list to load before saving." : null}
          taken={mates.map((m) => m.name)} onClose={() => {
            setSheet(null);
            if (edit.lost || (edit.rename?.target && !mates.some(m => m.name === edit.rename?.name))) recoverSelection();
          }}
          onSaved={(name) => {
            if (slug !== edit.slug) return;
            setSheet(null);
            if (edit.lost && !mates.some(m => m.name === name)) recoverSelection();
            else setSelected(name);
            void reloadMates();
            loadPresets();
            toast(`Saved @${name}`, { tone: "ok" });
          }} />
      )}
      {action?.kind === "runs" && (
        <RunsOnSheet key={action.id} stackedBack={stacked} title={`What does @${action.mate.name} run on?`} ais={gallery?.ais ?? null} note="It keeps its name, jobs and memory."
          value={{ provider: action.mate.runsOn.ai, model: action.mate.runsOn.model, effort: action.mate.runsOn.effort }} onClose={() => setSheet(null)}
          busy={action.saving} invalid={action.invalid ? "The board or teammate changed. Reopen Runs on to make changes." : undefined}
          onDone={async (v) => {
            if (action.invalid || action.saving || current.current !== action) return;
            const saving = { ...action, saving: true };
            current.current = saving;
            const m = action.mate;
            setSheet(saving);
            try {
              await api.updateTeammate(action.slug, m.name, { provider: v.provider, model: v.model, effort: v.effort }, m);
              if (current.current !== saving) return;
              const latest = await api.teammates(action.slug).catch(() => null);
              if (current.current !== saving) return;
              setSheet(null);
              void reloadMates();
              const now = latest?.teammates.find((x) => x.name === m.name);
              const ownDesks = m.counts?.desks ?? 0;
              toast(`@${m.name} runs on ${SOFTWARE[v.provider]} now${now && !now.canWork ? (now.restsTill ? ` and rests till ${new Date(now.restsTill).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : `, but ${(now.why ?? "it can't work yet").replace(/\.$/, "").toLowerCase()}`) : !m.canWork && ownDesks ? `. Its ${ownDesks === 1 ? "desk carries" : "desks carry"} on` : ""}`, { tone: "ok" });
            } catch (e) {
              if (current.current !== saving) return;
              const invalid = [404, 409].includes((e as { status: number }).status);
              setSheet({ ...action, invalid });
              if (!invalid) toast((e as Error).message, { tone: "error" });
            }
          }} />
      )}
      {sheet && sheet.kind === "job" && (
        <JobSheet job={{ ...sheet.job, who: (team?.jobs ?? []).find((j) => j.id === sheet.job.id)?.who ?? cur?.name ?? null }} mates={mates} onClose={() => setSheet(null)}
          onPick={async (name) => {
            await api.setJobs(slug, { [sheet.job.id]: name }, sheet.job.kind === "small" ? (sheet.job.scope === "global" ? "global" : undefined) : undefined);
            setSheet(null);
            await reloadMates();
            toast(`@${name} does “${sheet.job.title}” now`, { tone: "ok" });
          }} />
      )}
      {sheet && sheet.kind === "learned" && (
        <MemorySheet slug={slug} name={sheet.name} onClose={() => setSheet(null)} onChanged={() => { void reload(); loadMemory(); }} onOpenTicket={onOpenTicket} />
      )}
      {action?.kind === "delete" && (
        <DeleteSheet key={action.id} stacked={stacked} slug={action.slug} mate={action.mate} mates={action.roster} invalid={action.invalid}
          onClose={() => setSheet(null)} onDone={deleted} />
      )}
    </div>
  );
}

/** No AI is signed in: the same desk, empty, and the ways to sign in. */
function NobodyCanWork({ count, gallery, onRetry }: { count: number; gallery: TeammateGallery | null; onRetry: () => Promise<unknown> }) {
  const providers = useProviders();
  const saved = useSavedAvatars();
  const [getting, setGetting] = useState<ProviderId | null>(null);
  return (
    <div className="tp-empty">
      <CloseUpDesk mate={null} height={176} plate={<span className="tp-muted">Nobody here yet</span>} />
      <div className="tp-pad">
        <h3 className="tp-title">Nobody can work yet</h3>
        <p className="tp-muted">Your {plural(count, "teammate")} {count === 1 ? "needs" : "need"} an AI to run on. Sign in to one you already pay for.</p>
        <ul className="tp-ais">
          {PROVIDERS.map((id, i) => {
            const here = aiHere(providers, gallery?.ais, id), open = getting === id;
            return (
              <li key={id}>
                <div className="tp-ln">
                  <DeskFace mate={deskMate(id, { saved })} size={40} still />
                  <span className="tp-ln-n"><span className="tp-ln-t">{SOFTWARE[id]}</span><small>{here ? "Found on this computer" : "Not installed yet"}</small></span>
                  <button type="button" className={`btn${!i && !getting ? " primary" : ""}`} aria-expanded={open} aria-label={`${here ? "Sign in to" : "Install"} ${SOFTWARE[id]}`}
                    onClick={() => setGetting(open ? null : id)}>{here ? "Sign in" : "Install"}</button>
                </div>
                {open && <GetAi id={id} installed={here} onChecked={onRetry} onClose={() => setGetting(null)} />}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
