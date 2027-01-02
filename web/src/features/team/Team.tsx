import { usePageScroll } from "../settings/pageScroll";
import { usePhoneDetail } from "../../app/PhonePage";
// The Team page: three tabs, Teammates, Squads and Defaults. Teammates is a card each (TeammateList.tsx); a card opens
// that teammate at full width (TeammatePage.tsx) with a way back to the cards. Every change goes through a sheet
// (TeamSheets.tsx, RunsOnSheet.tsx). Squads lists who joins a huddle and the past huddles below; Defaults
// is the settings editor. What teammates know has a page of its own (MemoryPage.tsx).
import { useDeleted } from "../../hooks/botNames";
import { TeamDefaults } from "../settings/BoardSettingsDialog";
import { BotEditor } from "./BotProfile";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type Huddle, type HuddlePreset, type HuddleTemplate, type Level, type RosterEntry, type SquadCardRef, type SquadDraft, type TeamUsage, type Teammate, type TeammateGallery, type TeammateJob } from "../../lib/api";
import { useAvatar } from "../avatar/AvatarFace";
import type { FaceMood } from "../avatar/avatarLook";
import { AvatarFace } from "../avatar/AvatarFace";
import { TeamSquads } from "../huddle/HuddleTemplates";
import { HuddleList } from "../huddle/HuddleList";
import { liveHuddleCount, useAllHuddles, type MeetingHistory } from "../huddle/huddle";
import { LoadState } from "../../components/formParts";
import { ChevronLeftIcon, PlusIcon } from "../../components/icons";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { useEdgeFade } from "../../hooks/useEdgeFade";
import { useBackEntry } from "../../app/backEntry";
import { KeyHint } from "../../components/KeyHint";
import { usePhone } from "../../hooks/usePhone";
import { offeredAis, useProviders } from "../../hooks/useProviders";
import { useTeammates } from "../../hooks/useTeammates";
import { toast } from "../../components/toast";
import { CloseUpDesk } from "../desk/CloseUpDesk";
import { AddTeammate } from "../joining/AddTeammate";
import { GetAi, aiHere } from "../joining/GetAi";
import { SOFTWARE } from "../joining/joinText";
import { PROVIDERS, type ProviderId } from "../../lib/models";
import { TeammateEditor, draftFromProposal, type EditorDraft } from "./TeammateEditor";
import { RunsOnSheet } from "./RunsOnSheet";
import { pressPageCard } from "../../lib/pageCard";
import type { TeammateEditRequest } from "./teammateText";
import { TeammateList } from "./TeammateList";
import { TeammatePage } from "./TeammatePage";
import { DeleteSheet, EditSheet, JobSheet } from "./TeamSheets";
import { nobodyCanWork, plural, teamOrder } from "./teamPageText";

const VIEW_KEY = "ckanban.team.view";
/** The list is read again this often while the page is shown (where everyone is: a cheap read from memory). */
const LIST_EVERY_MS = 20_000;

export type TeamView = "teammates" | "squads" | "defaults";
/** Today's tab from what an older version saved (Memory was one, before it had its own page). */
const viewOf = (v: string | null): TeamView => v === "defaults" ? "defaults" : (v === "templates" || v === "huddles" || v === "squads" ? "squads" : "teammates");

/** What Start huddle opens: a roster with one teammate, several (`roster`: picked in Call a meeting), or a squad
 *  (`template`: its name). `question`: what was already typed there, in place of the ticket's own text. */
export type HuddleSeed = ({ preset: string } | { roster: RosterEntry[] } | { template: string }) & { question?: string };

export type UsageMap = Record<string, TeamUsage>;

/**
 * What the Team page is asked to show: one of its tabs (`board`: Defaults on this board's own choices, not all boards'; `accounts`: Defaults at the Claude accounts, opened from this teammate's page, where Back returns), Who joins next?, the editor filled in (a proposal's Edit first), a
 * teammate (`cards`: it was opened from its card, so Back goes to the cards first), the past meetings, the squads, or the squad editor filled in (a squad card's Edit first, "Save as squad…").
 */
export type TeamRequest = { action: "show"; view: TeamView; board?: boolean; accounts?: string } | { action: "new" } | ({ action: "edit" } & TeammateEditRequest) | { action: "open"; name: string; cards?: boolean; settings?: boolean } | { action: "huddles" }
  | { action: "squads" } | { action: "squad"; draft: SquadDraft; card?: SquadCardRef };

/** One teammate's saved or default face. */
export function TeammateAvatar({ name, big, size, mood, live }: { name: string; big?: boolean; size?: number; ai?: string | null; mood?: FaceMood; live?: boolean }) {
  return <AvatarFace look={useAvatar(name)} mood={mood} size={size ?? (big ? 36 : 22)} live={live} className={useDeleted(name) ? "tm-face gone" : "tm-face"} />;
}

type Sheet =
  | { kind: "edit"; slug: string; mate: Teammate; lost?: boolean; rename?: { name: string; target?: string } } | { kind: "job"; job: TeammateJob }
  | { kind: "delete" | "runs"; id: number; slug: string; mate: Teammate; roster: Teammate[]; invalid?: boolean; saving?: boolean };

export function TeamPage({ onDirty, slug, boardName, request, onPlace, onStartHuddle, onOpenHuddle, onOpenTicket, onOpenMemory, huddles = [], meetingHistory }: {
  slug: string;
  boardName: string;
  /** `n` changes for each request. */
  request?: (TeamRequest & { n: number }) | null;
  /** Told what shows (a teammate or a tab), as the request that shows it again, so coming Back to this page can. */
  onPlace?: (place: TeamRequest) => void;
  /** Start a meeting: always on a new ticket in Planning. */
  onStartHuddle: (seed: HuddleSeed) => void;
  /** Open a ticket's Huddle tab (a meeting on this board). */
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
  /** Open a ticket (a desk). */
  onOpenTicket?: (id: string) => void;
  /** Open the Memory page. */
  onOpenMemory: () => void;
  /** The board's huddles (kept live by the App), for the past meetings. */
  huddles?: Huddle[];
  onDirty?: (v: boolean) => void;
  meetingHistory?: MeetingHistory;
}) {
  const [view, setView] = useState<TeamView>(() => {
    try { return viewOf(localStorage.getItem(VIEW_KEY)); } catch { return "teammates"; }
  });
  useEffect(() => { try { localStorage.setItem(VIEW_KEY, view); } catch {} }, [view]);
  const { mates: team, reload, error: listError, retry: retryList } = useTeammates(slug);
  const mates = useMemo(() => teamOrder(team?.teammates ?? []), [team]);
  const [presets, setPresets] = useState<HuddlePreset[] | null>(null);
  const [templates, setTemplates] = useState<HuddleTemplate[] | null>(null);
  const [usage, setUsage] = useState<{ teammates: UsageMap; templates: UsageMap } | null>(null);
  const [gallery, setGallery] = useState<TeammateGallery | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [adding, setAdding] = useState(false);
  /** A proposal's "Edit first": the full editor in the page's place. */
  const [proposal, setProposal] = useState<{ draft: EditorDraft; isNew: boolean; scope: Level; card?: TeammateEditRequest["card"] } | null>(null);
  const [proposalDirty, setProposalDirty] = useState(false);
  /** Whose choices Defaults shows: a board, or "" for all boards. */
  const [scope, setScope] = useState("");
  const [defaultsDirty, setDefaultsDirty] = useState(false);
  const [squadDirty, setSquadDirty] = useState(false);
  const dirty = defaultsDirty || squadDirty || (!!proposal && proposalDirty);
  useEffect(() => {
    onDirty?.(dirty);
    return () => onDirty?.(false);
  }, [onDirty, dirty]);
  const ask = useDiscardAsk(dirty);
  const phone = usePhone();
  const [newSquad, setNewSquad] = useState(0);
  const [editingSquad, setEditingSquad] = useState(false);
  const squadButton = !editingSquad && (
    <button type="button" className={phone ? "btn" : "btn tp-add"} data-new-squad onClick={() => setNewSquad(1)}
      aria-label="New squad" title={phone ? undefined : "New squad (Shift+N)"}>
      <PlusIcon size={16} /> New squad{!phone && <KeyHint keys="⇧N" />}
    </button>
  );
  const [squadEdit, setSquadEdit] = useState<{ draft: SquadDraft; card?: SquadCardRef; n: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  /** The page shows `selected` (or a proposal); closed, the cards remember it for the keyboard. */
  const [opened, setOpened] = useState(false);
  /** A link from elsewhere opened the teammate: Back leaves for there instead of stopping at the cards. */
  const [direct, setDirect] = useState(false);
  /** Defaults was opened from this teammate's Accounts row: Back returns to the teammate. */
  const [accountsOf, setAccountsOf] = useState<string | null>(null);
  const [listBoard, setListBoard] = useState(slug);
  if (listBoard !== slug) {
    setListBoard(slug);
    setSelected(null);
    setAccountsOf(null);
    setOpened(false);
  }
  const root = useRef<HTMLDivElement>(null);
  const fail = (e: unknown) => setErr((e as Error).message);

  const loadPresets = () => api.huddlePresets(slug).then(setPresets).catch(fail);
  const loadTemplates = () => api.huddleTemplates(slug).then(setTemplates).catch(fail);
  const loadGallery = () => api.teammateGallery(slug).then(setGallery).catch(fail);
  const reloadMates = async () => { await reload(); setRefresh((n) => n + 1); };
  useEffect(() => {
    loadPresets();
    loadGallery();
    loadTemplates();
    api.teamUsage().then(setUsage).catch(() => setUsage((u) => u ?? { teammates: {}, templates: {} }));
    // Where everyone is changes with the work on the board: read the list again now and then while it is shown.
    const t = setInterval(() => { if (document.visibilityState === "visible") void reload(); }, LIST_EVERY_MS);
    return () => clearInterval(t);
  }, [slug]);

  const [settings, setSettings] = useState(false);
  const openMate = (name: string, link = false, setup = false) => { setSettings(setup); setAccountsOf(null); setDirect(link); setView("teammates"); setProposal(null); setSelected(name); setOpened(true); };
  const addTeammate = () => ask.leave(() => { setErr(null); setAdding(true); });
  const back = () => ask.leave(() => { setSheet(s => s?.kind === "delete" || s?.kind === "runs" ? null : s); setProposal(null); setProposalDirty(false); setOpened(false); });
  const showPage = view === "teammates" && opened;
  const fromMate = view === "defaults" ? accountsOf : null;
  const openAccounts = (name: string) => { setErr(null); setAccountsOf(name); setScope(""); setView("defaults"); };
  const backToMate = () => ask.leave(() => { setErr(null); openMate(accountsOf!, direct, true); });
  // `keep`: a ticket opened from the teammate carries it, so a dialog closing over that ticket doesn't close the teammate.
  const sharedHeader = usePhoneDetail();
  useBackEntry((showPage || !!fromMate) && !direct, back, { keep: true });
  useBackEntry(!!fromMate, backToMate, { keep: true });
  const place = showPage && !proposal ? selected : null;
  usePageScroll(root, JSON.stringify([slug, view, place, settings, scope]));
  useEffect(() => { onPlace?.(place ? { action: "open", name: place, cards: !direct, ...(settings && { settings }) } : { action: "show", view, board: view === "defaults" && scope === slug, ...(fromMate ? { accounts: fromMate } : {}) }); }, [onPlace, place, view, direct, settings, scope, slug, fromMate]);
  const tabFade = useEdgeFade<HTMLDivElement>();

  const answer = (r: NonNullable<typeof request>) => {
    setErr(null);
    setProposal(null);
    setProposalDirty(false);
    if (r.action === "open") {
      openMate(r.name, !r.cards, r.settings);
      void reload();
    } else if (r.action === "edit") {
      setDirect(true);
      setView("teammates");
      setOpened(true);
      const fallback = { provider: gallery?.default.provider ?? "claude", model: gallery?.default.model ?? null, effort: gallery?.default.effort ?? null } as const;
      setProposal({ draft: draftFromProposal(r.draft, fallback), isNew: r.isNew, scope: r.scope, card: r.card });
    } else {
      setOpened(false);
      setView(r.action === "show" ? r.view : "squads");
      if (r.action === "show") setScope(r.board ? slug : "");
      const mate = (r.action === "show" && r.view === "defaults" && r.accounts) || null;
      setAccountsOf(mate);
      if (mate) { setDirect(false); setSelected(mate); }
      if (r.action === "huddles") setTimeout(() => document.getElementById(`tp-meetings-${slug}`)?.scrollIntoView({ block: "start" }), 50);
      if (r.action === "squad") setSquadEdit({ draft: r.draft, card: r.card, n: r.n });
      if (r.action === "squad" || r.action === "squads") loadTemplates();
    }
  };
  // An effect, so a teammate asked for adds its Back step after the page's own (App.tsx).
  useEffect(() => {
    if (!request) return;
    if (request.action === "new") addTeammate();
    else ask.leave(() => answer(request));
  }, [request?.n]);

  const cur: Teammate | null = mates.find((m) => m.name === selected) ?? null;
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
    setSelected(null);
    setOpened(false);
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
  }, [team, proposal, view, edit, action, cur, slug, selected, mates]);
  // Run after the dialog has returned focus to its opener, which may also have disappeared.
  useEffect(() => {
    if (!recovering) return;
    setRecovering(false);
    const el = root.current;
    if (sheet || !el || (document.activeElement !== document.body && !el.contains(document.activeElement))) return;
    if (document.activeElement?.closest(".tp-list")) return;
    const next = el.querySelector<HTMLElement>("input.tp-find") ?? el.querySelector<HTMLElement>(".tp-cards button, .tp-empty button")
      ?? el.querySelector<HTMLElement>(".tp-top button");
    next?.focus({ preventScroll: true });
  }, [recovering, sheet]);
  const pick = (name: string) => ask.leave(() => { setDirect(false); setSettings(false); setSelected(name); setProposal(null); setProposalDirty(false); setErr(null); setOpened(true); });
  const liveCount = liveHuddleCount(huddles);
  useAllHuddles(view === "squads", meetingHistory?.load);
  const startHint = "A new ticket is made in Planning.";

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
    if (view !== "teammates" || proposal || adding || (action.slug !== slug && (action.kind === "delete" || action.saving))) {
      setSheet(null);
    } else if (action.kind === "runs" && !action.invalid && (action.slug !== slug || !sameRow(action.mate, cur))) {
      setSheet({ ...action, invalid: true, saving: false });
    }
  }
  const startAction = (kind: "delete" | "runs", mate: Teammate) => {
    setErr(null);
    setSheet({ kind, mate, slug, roster: mates, id: ++nextAction.current });
  };
  const deleted = (d: { id: string; handle: string; everywhere: boolean }) => {
    if (!action) return;
    // A list refresh may invalidate this sheet before the receipt arrives.
    if (current.current?.id === action.id) {
      setSheet(null);
      setSelected(null);
      setOpened(false);
      void reloadMates();
      loadPresets();
      loadTemplates();
    }
    // Identical strings are deduplicated by the toaster. Each receipt has its own Undo.
    toast(<>@{d.handle} was deleted from {d.everywhere ? "all boards" : boardName}</>, {
      // Under the 10 s after which the work at its desks goes on with whoever took them.
      ms: 8000,
      action: { label: "Undo", run: () => { void api.undoDeleteTeammate(action.slug, d.id).then(() => { void reload(); }, (e) => toast((e as Error).message, { tone: "error" })); } },
    });
  };

  const bots = team?.coreRevision != null || !!team?.legacyOwners || mates.some(m => m.botId);
  const nobody = !bots && team && nobodyCanWork(team.teammates);

  return (
    <div className="team tp" ref={root}>
      {!showPage && (
        <div className="tp-top">
          <h2 className="sr-only">Team</h2>
          <div className="segmented tp-tabs" role="tablist" aria-label="Team" {...tabFade}>
            {([["teammates", "Teammates"], ["squads", "Squads"], ["defaults", "Defaults"]] as const).map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={view === id} className={view === id ? "on" : undefined}
                onClick={() => ask.leave(() => { if (id !== view) setScope(""); setView(id); setAccountsOf(null); setErr(null); setProposal(null); setOpened(false); })}>
                {label}
                {id === "squads" && liveCount > 0 && <span className="tab-count ok">{liveCount} live</span>}
              </button>
            ))}
          </div>
          <span className="spacer" />
          {view === "squads" ? !phone && squadButton : (
            <button type="button" className="btn tp-add" onClick={addTeammate} aria-label="Add teammate" title="Add teammate (Shift+N)"><PlusIcon size={16} />{!phone && " Add teammate"}<KeyHint keys="⇧N" /></button>
          )}
        </div>
      )}
      {err && <p className="tp-alert tp-pad-s" role="alert">{err}</p>}

      {fromMate && !sharedHeader && <div className="bset-back"><button type="button" className="tp-back" onClick={backToMate}><ChevronLeftIcon size={16} /> @{mates.find((m) => m.name === fromMate)?.handle ?? fromMate}</button></div>}
      {view === "defaults" && <TeamDefaults key={`${slug}/${fromMate ?? ""}`} openAccounts={!!fromMate} slug={slug} scope={scope} onScope={setScope} reload={reload} onDirty={setDefaultsDirty} onAddTeammate={addTeammate} />}
      {view === "teammates" && (
        team === null ? <LoadState error={listError} onRetry={retryList} rows={4} className="tm-loading" />
        : nobody ? <NobodyCanWork count={team.teammates.length} gallery={gallery} onRetry={async () => { await reloadMates(); await loadGallery(); }} />
        : !mates.length ? (
          <div className="tp-empty">
            <CloseUpDesk mate={null} height={176} plate={<span className="tp-muted">Nobody here yet</span>} />
            <div className="tp-pad"><p className="tp-muted">No teammates on this board yet.</p><button type="button" className="btn primary" onClick={addTeammate}>Add teammate</button></div>
          </div>
        ) : (
          <div className="tp-team">
            <TeammateList key={slug} slug={slug} mates={mates} hidden={showPage} editing={!!edit} selected={selected} onPick={pick} onAdd={addTeammate} />
            {showPage && (
              <div className="tp-side"><div className="tp-in">
                {!sharedHeader && <button type="button" className="tp-back" onClick={back}><ChevronLeftIcon size={16} /> All teammates</button>}
                {proposal ? (
                  <TeammateEditor key={proposal.isNew ? "new" : proposal.draft.name} slug={slug} boardName={boardName} initial={proposal.draft} isNew={proposal.isNew}
                    scope={proposal.scope} ais={gallery?.ais ?? null} current={presets?.find((p) => p.name === proposal.draft.name) ?? null} taken={mates.map((p) => p.name)}
                    saveLabel={(d) => (proposal.isNew ? (d.name ? `Add @${d.name}` : "Add teammate") : "Save")} onDirty={setProposalDirty}
                    onSaved={(p, scope) => {
                      const c = proposal.card;
                      if (c && "chat" in c) pressPageCard(c, async () => {}, () => ({ state: "saved", name: p.name, scope, board: slug })).catch(fail);
                      else if (c) api.answerTeammateCard(slug, c.ticketId, c.uuid, { state: "saved", name: p.name, scope }).catch(fail);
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
                  <TeammatePage key={cur.name} settings={settings} onSettings={setSettings} slug={slug} mate={cur} only={mates.length === 1} boardJobs={team.jobs ?? []}
                    usage={usage?.teammates[cur.name]} refresh={refresh} ais={gallery?.ais ?? null} refreshTeam={() => void reloadMates()}
                    actions={{
                      onEdit: () => setSheet({ kind: "edit", slug, mate: cur }),
                      onRunsOn: () => startAction("runs", cur),
                      onJob: (job) => setSheet({ kind: "job", job }),
                      onMemory: onOpenMemory,
                      onAccounts: () => openAccounts(cur.name),
                      onMakeDefault: () => void makeDefault(cur),
                      onInherit: team?.boardOverride === cur.name ? () => void makeDefault(cur, true) : undefined,
                      onDelete: () => startAction("delete", cur),
                      onOpenTicket, onOpenHuddle,
                      onStartMeeting: () => onStartHuddle({ preset: cur.name }),
                    }} />
                ) : <p className="tp-muted" role="status">This teammate isn’t on this board.</p>}
              </div></div>
            )}
          </div>
        )
      )}

      {view === "squads" && (
        <div className="tp-single"><div className="tp-in">
          <TeamSquads slug={slug} squads={templates ?? []} loading={templates === null} filtered={false} presets={presets} usage={usage?.templates ?? null}
            phoneButton={phone && squadButton} onEditing={setEditingSquad}
            onRequestHandled={() => { setNewSquad(0); setSquadEdit(null); }}
            startHint={startHint} newRequest={newSquad} editRequest={squadEdit} onChanged={() => { loadTemplates(); loadPresets(); }} onError={setErr} onDirty={setSquadDirty}
            onStart={(name) => onStartHuddle({ template: name })} />
          <section id={`tp-meetings-${slug}`} className="tp-meetings" aria-label="Huddles">
            <h3 className="tp-h">Huddles</h3>
            <HuddleList huddles={huddles} history={meetingHistory} onOpen={onOpenHuddle} />
          </section>
        </div></div>
      )}

      {ask.dialog}
      {adding && bots && <BotEditor key={slug} slug={slug} ais={gallery?.ais ?? null} onClose={() => setAdding(false)}
        saved={(id) => { setAdding(false); loadGallery(); void reloadMates().then(() => openMate(id)); }} />}
      {adding && team && !bots && (
        <AddTeammate slug={slug} onClose={() => setAdding(false)} onJoined={(name) => { loadPresets(); loadGallery(); if (name) setAdding(false); void reloadMates().then(() => { if (name) openMate(name); }); }}
          onOpen={(name) => { setAdding(false); openMate(name); }} />
      )}
      {edit && (
        <EditSheet slug={edit.slug} mate={edit.mate}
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
        <RunsOnSheet key={action.id} title={`What does @${action.mate.name} run on?`} ais={gallery?.ais ?? null} note="It keeps its name, jobs and memory."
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
            toast(`@${mates.find(m => m.name === name)?.handle ?? name} does “${sheet.job.title}” now`, { tone: "ok" });
          }} />
      )}
      {action?.kind === "delete" && (
        <DeleteSheet key={action.id} slug={action.slug} mate={action.mate} mates={action.roster}
          onClose={() => setSheet(null)} onDone={deleted} />
      )}
    </div>
  );
}

/** No AI is signed in: the same desk, empty, and the ways to sign in. */
function NobodyCanWork({ count, gallery, onRetry }: { count: number; gallery: TeammateGallery | null; onRetry: () => Promise<unknown> }) {
  const providers = useProviders();
  const [getting, setGetting] = useState<ProviderId | null>(null);
  return (
    <div className="tp-empty">
      <CloseUpDesk mate={null} height={176} plate={<span className="tp-muted">Nobody here yet</span>} />
      <div className="tp-pad">
        <h3 className="tp-title">Nobody can work yet</h3>
        <p className="tp-muted">Your {plural(count, "teammate")} {count === 1 ? "needs" : "need"} an AI to run on. Sign in to one you already pay for.</p>
        <ul className="tp-ais">
          {offeredAis(providers).map((id, i) => {
            const here = aiHere(providers, gallery?.ais, id), open = getting === id;
            return (
              <li key={id}>
                <div className="tp-ln">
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
