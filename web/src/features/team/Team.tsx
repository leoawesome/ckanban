import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { api, subscribe, type Huddle, type HuddleNote, type HuddleNotes, type HuddlePreset, type HuddleTemplate, type LearnedView, type Level, type SquadCardRef, type SquadDraft, type TeamUsage } from "../../lib/api";
import { LearnedPane } from "../settings/Learned";
import { AvatarFace, saveBotName, useAvatar, useBotName, useClaudeName, useSavedAvatars } from "../avatar/AvatarFace";
import { BOT_NAMES, cleanBotName, MAX_CLAUDE_NAME, type NamedBot } from "../avatar/avatarLook";
import { providerInfo, useProviders } from "../../hooks/useProviders";
import { openAvatarEditor } from "../avatar/AvatarEditor";
import { Select } from "../../components/Select";
import { TeamSquads } from "../huddle/HuddleTemplates";
import { HuddleList } from "../huddle/HuddleList";
import { fullTime, timeAgo } from "../../lib/time";
import { botGroupTitle, botMatches, codexListed, plural, resetTitle, scopeChip, usageText } from "./teamText";
import type { TeammateEditRequest } from "./teammateText";
import { aboutPct } from "../../lib/plan";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { liveHuddleCount, useAllHuddles } from "../huddle/huddle";
import { modelOptions } from "../../lib/models";
import { useEdgeFade } from "../../hooks/useEdgeFade";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { PhoneBar } from "../schedules/AutomationsDialog";
import { FormError, LoadState } from "../../components/formParts";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { useBackEntry } from "../../app/backEntry";
import { usePhone } from "../../hooks/usePhone";
import { toast } from "../../components/toast";

const ALL_ROLES = "_all";
const MAIN = "main";
/** The list's Claude row (not a teammate; ':' can't be in a handle). */
const CLAUDE_ROW = ":claude";
/** The list's Codex row, shown once Codex is installed here or has a saved look or name. */
const CODEX_ROW = ":codex";
const VIEW_KEY = "ckanban.team.view";

type View = "teammates" | "templates" | "huddles" | "notes" | "learned";
type Draft = Pick<HuddlePreset, "name" | "role" | "prompt" | "model" | "mode" | "lead" | "canEdit" | "workspace">;
const EMPTY: Draft = { name: "", role: "", prompt: "", model: null, mode: "tagged", lead: false, canEdit: false, workspace: "shared" };

/** What Start huddle opens: a roster with one teammate, or a squad (`template`: its name). */
export type HuddleSeed = { preset: string } | { template: string };

export type UsageMap = Record<string, TeamUsage>;

/**
 * What the Team tab is asked to show: the new-teammate editor, the editor prefilled (a proposal's Edit first), a teammate,
 * the huddles, the squads, or the squad editor filled in (a squad card's Edit first, "Save as squad…"'s Open the editor;
 * card: the card its save answers).
 */
export type TeamRequest = { action: "new" } | ({ action: "edit" } & TeammateEditRequest) | { action: "open"; name: string } | { action: "huddles" } | { action: "learned" }
  | { action: "squads" } | { action: "squad"; draft: SquadDraft; card?: SquadCardRef };

/** Enter in these inputs must not submit anything around them. */
const noSubmit = (e: KeyboardEvent) => {
  if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement)) e.preventDefault();
};

/** A teammate's settings in plain words: "Wakes when @mentioned · reads only · sonnet · built-in". */
function metaText(p: HuddlePreset): string {
  const where = p.builtin ? "built-in" : p.source === "board" && !p.base ? "this board only" : "all boards";
  const changed = p.source === "board" && p.base ? "changed on this board" : p.source === "global" && p.builtin ? "changed for all boards" : null;
  if (p.name === MAIN) return ["The ticket's own session (@main)", p.mode === "tagged" ? "wakes when @mentioned" : "reads every message", where, changed].filter(Boolean).join(" · ");
  return [
    p.mode === "tagged" ? "Wakes when @mentioned" : "Reads every message",
    p.canEdit ? "changes files (own copy, hands them in)" : "reads only",
    p.lead && "lead: can add teammates",
    p.model ?? "board's model",
    where, changed,
  ].filter(Boolean).join(" · ");
}

/** A teammate's (or Claude's: "claude") face, as saved in the avatar editor or its default. */
export function TeammateAvatar({ name, big }: { name: string; big?: boolean }) {
  return <AvatarFace look={useAvatar(name)} size={big ? 36 : 22} className="tm-face" />;
}

/**
 * The dock's Team tab: teammates (huddle role presets), squads (saved huddles), the notes every teammate gets, and what the board
 * learned on its own, in one place.
 * Teammates are saved for all boards by default, or for this board only; a board's own version overrides the other.
 */
export function TeamTab({ slug, boardName, active, openTicket, request, onStartHuddle, onOpenHuddle, onOpenTicket, huddles = [] }: {
  slug: string;
  boardName: string;
  /** The tab is visible: usage and lists refresh each time it is shown again. */
  active: boolean;
  /** The ticket open in the drawer: Start huddle goes there (else to a new ticket in Planning). */
  openTicket: { id: string; title: string } | null;
  /** `n` changes for each request. */
  request?: (TeamRequest & { n: number }) | null;
  onStartHuddle: (seed: HuddleSeed) => void;
  /** Open a ticket's Huddle tab (a huddle on this board). */
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
  /** Open a ticket (where a learned lesson came from). */
  onOpenTicket?: (id: string) => void;
  /** The board's huddles (kept live by the App), for the Huddles view. */
  huddles?: Huddle[];
}) {
  const viewsFade = useEdgeFade<HTMLDivElement>();
  const [view, setView] = useState<View>(() => {
    try {
      const v = localStorage.getItem(VIEW_KEY);
      return v === "templates" || v === "huddles" || v === "notes" || v === "learned" ? v : "teammates";
    } catch {
      return "teammates";
    }
  });
  const [filter, setFilter] = useState("");
  const [presets, setPresets] = useState<HuddlePreset[] | null>(null);
  const [templates, setTemplates] = useState<HuddleTemplate[] | null>(null);
  const [notes, setNotes] = useState<{ notes: HuddleNotes; cap: number } | null>(null);
  const [usage, setUsage] = useState<{ teammates: UsageMap; templates: UsageMap } | null>(null);
  const [learned, setLearned] = useState<LearnedView | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ draft: Draft; isNew: boolean; scope: Level; card?: TeammateEditRequest["card"] } | null>(null);
  /** Squads view: open the new-squad editor, or the editor filled in from a card; n changes per request. */
  const [newTemplate, setNewTemplate] = useState(0);
  const [squadEdit, setSquadEdit] = useState<{ draft: SquadDraft; card?: SquadCardRef; n: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  /** The teammate editor has unsaved edits: leaving it (another row, Cancel, another view) asks first. */
  const [editDirty, setEditDirty] = useState(false);
  const ask = useDiscardAsk(!!editing && editDirty);
  /** Phone: the picked teammate (or the editor) fills the screen, with a back arrow to the list. */
  const phone = usePhone();
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<HuddlePreset | null>(null);
  const fail = (e: unknown) => setErr((e as Error).message);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {}
  }, [view]);

  const loadPresets = () => api.huddlePresets(slug).then(setPresets).catch(fail);
  const loadTemplates = () => api.huddleTemplates(slug).then(setTemplates).catch(fail);
  useEffect(() => {
    if (!active) return;
    loadPresets();
    loadTemplates();
    api.huddleNotes(slug).then(setNotes).catch(fail);
    api.teamUsage().then(setUsage).catch(() => setUsage((u) => u ?? { teammates: {}, templates: {} }));
  }, [slug, active]);

  const loadLearned = () => api.learned(slug).then(setLearned).catch(fail);
  useEffect(() => {
    if (!active) return;
    loadLearned();
    return subscribe((e) => {
      if (e.type === "learned.updated" && (e.profile === slug || e.profile === null)) loadLearned();
    });
  }, [slug, active]);
  // Opening the view counts what was saved so far as seen (the Team button's "new" goes away).
  useEffect(() => {
    if (active && view === "learned" && learned?.newCount) api.learnedSeen(slug).then(setLearned).catch(() => {});
  }, [slug, active, view, learned?.newCount]);

  const newTeammate = () => ask.leave(() => {
    setErr(null);
    setView("teammates");
    setEditing({ draft: { ...EMPTY }, isNew: true, scope: "global" });
    setEditDirty(false);
    setPhoneOpen(true);
  });
  const closeEditor = () => ask.leave(() => { setEditing(null); setEditDirty(false); });
  const back = () => ask.leave(() => { setEditing(null); setEditDirty(false); setPhoneOpen(false); });
  useBackEntry(phone && phoneOpen && view === "teammates", back);
  useEffect(() => {
    if (!request) return;
    setErr(null);
    if (request.action === "new") return newTeammate();
    if (request.action === "huddles") return setView("huddles");
    if (request.action === "learned") return setView("learned");
    if (request.action === "squads" || request.action === "squad") {
      setView("templates");
      setFilter("");
      if (request.action === "squad") setSquadEdit({ draft: request.draft, card: request.card, n: request.n });
      loadTemplates();
      return;
    }
    setView("teammates");
    setFilter("");
    setPhoneOpen(true);
    setEditDirty(false);
    if (request.action === "edit") return setEditing({ draft: { ...request.draft }, isNew: request.isNew, scope: request.scope, card: request.card });
    setEditing(null);
    setSelected(request.name);
    loadPresets();
  }, [request?.n]);

  const q = filter.trim().toLowerCase();
  const shown = useMemo(() => (presets ?? []).filter((p) => !q || [p.name, p.role, p.prompt].some((s) => s.toLowerCase().includes(q))), [presets, q]);
  const shownTemplates = useMemo(() => (templates ?? []).filter((t) => !q || [t.name, t.label, t.description].some((s) => s.toLowerCase().includes(q))), [templates, q]);
  const claudeName = useClaudeName();
  const codexName = useBotName("codex");
  const savedAvatars = useSavedAvatars();
  const providers = useProviders();
  const codexHere = codexListed(!!providerInfo(providers, "codex")?.installed, savedAvatars);
  const showClaude = botMatches(q, "claude", claudeName, BOT_TEXT.claude.role);
  const showCodex = codexHere && botMatches(q, "codex", codexName, BOT_TEXT.codex.role);
  const claudeOn = selected === CLAUDE_ROW && showClaude;
  const codexOn = selected === CODEX_ROW && showCodex;
  const botOn: NamedBot | null = claudeOn ? "claude" : codexOn ? "codex" : null;
  const cur = botOn ? null : presets?.find((p) => p.name === selected) ?? shown[0] ?? null;
  const editAvatar = (who: string) =>
    openAvatarEditor(who, [{ who: "claude", label: claudeName }, ...(codexHere ? [{ who: "codex", label: codexName }] : []), ...(presets ?? []).map((p) => ({ who: p.name, label: p.role || p.name }))]);
  const pick = (name: string) => ask.leave(() => { setSelected(name); setEditing(null); setEditDirty(false); setErr(null); setPhoneOpen(true); });
  const noteCount = (role: string) => (notes?.notes[role]?.general.length ?? 0) + (notes?.notes[role]?.repo.length ?? 0);
  const setRoleNotes = (role: string, scope: "general" | "repo", list: HuddleNote[]) =>
    setNotes((n) => n && { ...n, notes: { ...n.notes, [role]: { ...(n.notes[role] ?? { general: [], repo: [] }), [scope]: list } } });
  const saveNotes = async (role: string, scope: "general" | "repo", list: HuddleNote[]) => {
    setErr(null);
    try {
      setRoleNotes(role, scope, await api.setHuddleNotes(slug, role, scope, list));
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  };

  // When the tab strip scrolls sideways (phone), keep the picked tab in view. Moves only the strip's own scrollLeft:
  // scrollIntoView would also scroll the side panel's clipped body and cut off every line. Done in the next frame: moving it
  // during the commit set useEdgeFade's layout effect off in a render loop ("Maximum update depth exceeded").
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const strip = viewsFade.ref.current;
      const on = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!strip || !on || strip.scrollWidth <= strip.clientWidth) return;
      const pad = 12;
      const left = on.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft;
      if (left < strip.scrollLeft) strip.scrollLeft = Math.max(0, left - pad);
      else if (left + on.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = left + on.offsetWidth - strip.clientWidth + pad;
    });
    return () => cancelAnimationFrame(frame);
  }, [view, active, presets?.length, templates?.length]);

  const liveCount = liveHuddleCount(huddles);
  useAllHuddles(view === "huddles" && active, slug);
  const startHint = openTicket ? `Starts on the open ticket “${openTicket.title}”.` : "No ticket open: a new one is created in Planning.";

  return (
    <div className="team">
      <div className="team-bar">
        <div className="segmented" role="tablist" aria-label="Team" {...viewsFade}>
          {([["teammates", "Teammates", presets?.length], ["templates", "Squads", templates?.length], ["huddles", "Huddles", undefined], ["notes", "Notes for all", noteCount(ALL_ROLES)], ["learned", "Learned", undefined]] as const).map(([id, label, n]) => (
            <button key={id} role="tab" aria-selected={view === id} className={view === id ? "on" : undefined} onClick={() => ask.leave(() => { setView(id); setErr(null); setEditing(null); setEditDirty(false); setPhoneOpen(false); })}>
              {label}{n !== undefined ? ` · ${n}` : ""}
              {id === "huddles" && liveCount > 0 && <span className="tab-count ok">{liveCount} live</span>}
              {id === "learned" && !!learned?.newCount && <span className="tab-count">{learned.newCount} new</span>}
            </button>
          ))}
        </div>
        {(view === "teammates" || view === "templates") && (
          <input className="team-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={view === "templates" ? "Filter squads…" : "Filter teammates…"}
            aria-label="Filter" onKeyDown={(e) => { if (e.key === "Escape" && filter) { e.stopPropagation(); setFilter(""); } }} />
        )}
        <span className="spacer" />
        {err && <span className="team-err" role="alert" title={err}>{err}</span>}
        {view === "teammates" && !(phone && phoneOpen) && <button className="btn small ghost" onClick={newTeammate}>+ New teammate</button>}
        {view === "templates" && <button className="btn small ghost" onClick={() => setNewTemplate(Date.now())}>+ New squad</button>}
      </div>

      {view === "teammates" && (
        <div className={`team-body${phone ? (phoneOpen ? " phone-detail" : " phone-list") : ""}`}>
          {!(phone && phoneOpen) && <div className="tm-list" role="listbox" aria-label="Teammates">
            {presets === null && <LoadState error={err} onRetry={() => { setErr(null); loadPresets(); }} rows={4} className="tm-loading" />}
            {(showClaude || showCodex) && (
              <div role="group" aria-label={botGroupTitle(showClaude, showCodex)}>
                <div className="tm-grp">{botGroupTitle(showClaude, showCodex)}</div>
                {([["claude", CLAUDE_ROW, claudeName, showClaude, claudeOn], ["codex", CODEX_ROW, codexName, showCodex, codexOn]] as const).map(([bot, row, name, show, on]) => show && (
                  <div key={bot} role="option" aria-selected={!phone && on && !editing} tabIndex={0} className={`tm-row${!phone && on && !editing ? " sel" : ""}`}
                    onClick={() => pick(row)}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(row); } }}>
                    <TeammateAvatar name={bot} />
                    <span className="tm-names">
                      <span className="tm-name">{name}</span>
                      <span className="tm-role">{BOT_TEXT[bot].role}</span>
                    </span>
                    <span />
                  </div>
                ))}
              </div>
            )}
            {presets && !shown.length && !showClaude && !showCodex && <div className="muted small tm-empty">{q ? `No teammate matches “${filter.trim()}”.` : "No teammates yet."}</div>}
            {([["Built-in", shown.filter((p) => p.builtin)], ["Yours", shown.filter((p) => !p.builtin)]] as const).map(([title, list]) => list.length > 0 && (
              <div key={title} role="group" aria-label={title}>
                <div className="tm-grp">{title}</div>
                {list.map((p) => {
                  const chip = scopeChip(p);
                  const u = usage?.teammates[p.name];
                  const n = p.name === MAIN ? 0 : noteCount(p.name);
                  const on = !phone && cur?.name === p.name && !editing?.isNew;
                  return (
                    <div key={p.name} role="option" aria-selected={on} tabIndex={0} className={`tm-row${on ? " sel" : ""}`}
                      onClick={() => pick(p.name)}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(p.name); } }}>
                      <TeammateAvatar name={p.name} />
                      <span className="tm-names">
                        <span className="tm-name mono">{p.name}</span>
                        <span className="tm-role">{p.role}</span>
                        {chip && <span className={`tm-chip ${chip.tone}`}>{chip.text}</span>}
                      </span>
                      <span className="tm-stats" title={u?.lastUsed ? `Last used ${fullTime(u.lastUsed)} · counted on every board` : "Counted on every board"}>
                        {usage ? usageText(u) : ""}{n ? ` · ${plural(n, "note")}` : ""}
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>}
          {(!phone || phoneOpen) && <div className="tm-detail">
            {phone && <PhoneBar title={editing ? (editing.isNew ? "New teammate" : `Edit @${editing.draft.name}`) : claudeOn ? claudeName : codexOn ? codexName : cur ? `@${cur.name}` : "Teammate"} onBack={back} />}
            {editing ? (
              <TeammateEditor key={editing.isNew ? "new" : editing.draft.name} slug={slug} boardName={boardName} {...editing}
                current={presets?.find((p) => p.name === editing.draft.name) ?? null}
                onCancel={closeEditor} onDirty={setEditDirty}
                onSaved={(p, scope) => {
                  // Saved from a proposal's Edit first: the chat card says so.
                  if (editing.card) api.answerTeammateCard(slug, editing.card.ticketId, editing.card.uuid, { state: "saved", name: p.name, scope }).catch(fail);
                  setEditing(null);
                  setEditDirty(false);
                  setSelected(p.name);
                  loadPresets();
                }} />
            ) : botOn ? (
              <BotDetail key={botOn} bot={botOn} onAvatar={() => editAvatar(botOn)} />
            ) : cur ? (
              <TeammateDetail key={cur.name} onAvatar={() => editAvatar(cur.name)} slug={slug} p={cur} usage={usage?.teammates[cur.name]} notes={notes} startHint={startHint}
                onEdit={() => { setErr(null); setEditDirty(false); setEditing({ draft: draftOf(cur), isNew: false, scope: cur.source === "board" ? "board" : "global" }); }}
                onDelete={() => { setErr(null); setConfirmDelete(cur); }}
                onStart={() => onStartHuddle({ preset: cur.name })}
                onSaveNotes={(scope, list) => saveNotes(cur.name, scope, list)}
                onOpenHuddle={onOpenHuddle} />
            ) : (
              presets && <div className="muted small tm-empty">Pick a teammate.</div>
            )}
          </div>}
        </div>
      )}
      {ask.dialog}
      {confirmDelete && (
        <ConfirmDialog title={confirmDelete.base ? `Reset @${confirmDelete.name}?` : `Delete @${confirmDelete.name}?`}
          confirmLabel={confirmDelete.base ? "Reset" : "Delete"} busyLabel={confirmDelete.base ? "Resetting…" : "Deleting…"}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={async () => {
            const p = confirmDelete;
            setPresets((await api.deleteHuddlePreset(slug, p.name, p.source === "global" ? "global" : "board")).presets);
            setConfirmDelete(null);
            if (!p.base) setPhoneOpen(false);
          }}>
          <p>{confirmDelete.base ? resetTitle(confirmDelete) : "Huddles that already used it keep their transcript. Its notes stay saved."}</p>
        </ConfirmDialog>
      )}

      {view === "templates" && (
        <div className="team-body single">
          <TeamSquads slug={slug} squads={shownTemplates} loading={templates === null} filtered={!!q} presets={presets} usage={usage?.templates ?? null}
            startHint={startHint} newRequest={newTemplate} editRequest={squadEdit} onChanged={() => { loadTemplates(); loadPresets(); }} onError={setErr}
            onStart={(name) => onStartHuddle({ template: name })} />
        </div>
      )}

      {view === "huddles" && (
        <div className="team-body single">
          <HuddleList huddles={huddles} onOpen={onOpenHuddle} />
        </div>
      )}

      {view === "learned" && (
        <div className="team-body single">
          <LearnedPane slug={slug} view={learned} onChanged={loadLearned} onError={setErr} onOpenTicket={onOpenTicket} onOpenHuddle={onOpenHuddle} />
        </div>
      )}

      {view === "notes" && (
        <div className="team-body single">
          <div className="team-notes">
            <p className="muted small">Added to every new teammate's instructions in a huddle, on top of its own notes. Lessons that come up in two huddles land here on their own (see Learned).</p>
            {!notes ? <span className="muted small">Loading…</span> : (
              <div className="hn-cols">
                {(["general", "repo"] as const).map((scope) => (
                  <NotesColumn key={scope} title={scope === "general" ? "All repos" : `This repo · ${boardName}`} notes={notes.notes[ALL_ROLES]?.[scope] ?? []} cap={notes.cap}
                    onSave={(list) => saveNotes(ALL_ROLES, scope, list)} />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The words of each bot's row and pane. Claude's are as they were before Codex had a row. */
const BOT_TEXT: Record<NamedBot, { role: string; about: string; hint: string }> = {
  claude: {
    role: "Runs your tickets and chats",
    about: "The Claude that runs your tickets and chats with you. Its face shows what it's doing: thinking, working, waiting for you, done or stuck.",
    hint: "Its avatar and name are the same on every board. Teammates in huddles have their own avatar; pick one in the list to change it.",
  },
  codex: {
    role: "Runs tickets you give to Codex",
    about: "Codex runs the tickets you set to Codex, and their chats. Its face shows what it's doing: thinking, working, waiting for you, done or stuck.",
    hint: "Its avatar and name are the same on every board.",
  },
  gemini: {
    role: "Runs tickets you give to Gemini",
    about: "Gemini runs the tickets you set to Gemini, and their chats. Its face shows what it's doing: thinking, working, waiting for you, done or stuck.",
    hint: "Its avatar and name are the same on every board.",
  },
  grok: {
    role: "Runs tickets you give to Grok",
    about: "Grok runs the tickets you set to Grok, and their chats. Its face shows what it's doing: thinking, working, waiting for you, done or stuck.",
    hint: "Its avatar and name are the same on every board.",
  },
};

/** A bot row's pane (Claude, Codex): its avatar and the name the board shows for it can be changed here (it isn't a teammate,
 * so nothing else to set). */
function BotDetail({ bot, onAvatar }: { bot: NamedBot; onAvatar: () => void }) {
  const name = useBotName(bot);
  const renamed = name !== BOT_NAMES[bot];
  return (
    <div className="tm-pane">
      <div className="tm-head">
        <button type="button" className="tm-face-btn" onClick={onAvatar} aria-label={`Change ${name}'s avatar`} title="Change avatar"><TeammateAvatar name={bot} big /></button>
        <h3>{name}</h3>
        {renamed && <span className="tm-was">{BOT_NAMES[bot]}</span>}
        <span className="spacer" />
        <button className="btn small" onClick={onAvatar}>Change avatar</button>
      </div>
      <div className="tm-meta">{BOT_TEXT[bot].about}</div>
      <BotNameForm bot={bot} saved={name} />
      <div className="tm-hint">{BOT_TEXT[bot].hint}</div>
    </div>
  );
}

/** The name the board shows in place of a bot's own ("Claude", "Codex"; every board); empty goes back to its own. */
function BotNameForm({ bot, saved }: { bot: NamedBot; saved: string }) {
  const own = BOT_NAMES[bot];
  const shown = saved === own ? "" : saved;
  const [draft, setDraft] = useState(shown);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // A save from the avatar editor (or another tab) shows here too.
  useEffect(() => setDraft(shown), [shown]);
  const next = cleanBotName(draft, bot);
  const changed = next !== cleanBotName(shown, bot);
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const v = await saveBotName(bot, next);
      setDraft(cleanBotName(v[bot]?.name, bot));
      setMsg({ ok: true, text: "Saved for all boards." });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  // Claude keeps its old ids ("claude-name-input"); other bots get their own.
  const id = `${bot}-name`;
  return (
    <form className="claude-name" onSubmit={(e) => { e.preventDefault(); if (changed && !busy) void save(); }}>
      <label htmlFor={`${id}-input`}>Name on the board</label>
      <div className="claude-name-row">
        <input id={`${id}-input`} type="text" value={draft} placeholder={own} maxLength={MAX_CLAUDE_NAME} autoComplete="off" spellCheck={false}
          enterKeyHint="done" aria-describedby={`${id}-hint`}
          onKeyDown={(e) => { if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault(); }} onChange={(e) => { setDraft(e.target.value); setMsg(null); }} />
        <button type="submit" className="btn primary" disabled={busy || !changed}>{busy ? "Saving…" : "Save"}</button>
      </div>
      {msg ? <span className={`claude-name-msg${msg.ok ? "" : " err"}`} role={msg.ok ? "status" : "alert"}>{msg.text}</span>
        : <span id={`${id}-hint`} className="tm-hint">Shown in place of “{own}” where it replies and works. Leave it empty for {own}.</span>}
    </form>
  );
}

const draftOf = (p: HuddlePreset): Draft => ({ name: p.name, role: p.role, prompt: p.prompt, model: p.model, mode: p.mode, lead: p.lead, canEdit: p.canEdit, workspace: p.workspace });

function TeammateDetail({ slug, p, usage, notes, startHint, onEdit, onDelete, onStart, onSaveNotes, onOpenHuddle, onAvatar }: {
  slug: string;
  /** Open the avatar editor on this teammate. */
  onAvatar: () => void;
  p: HuddlePreset;
  usage: TeamUsage | undefined;
  notes: { notes: HuddleNotes; cap: number } | null;
  startHint: string;
  onEdit: () => void;
  onDelete: () => void;
  onStart: () => void;
  onSaveNotes: (scope: "general" | "repo", list: HuddleNote[]) => Promise<boolean>;
  onOpenHuddle?: (ticketId: string, huddleId?: string) => void;
}) {
  const main = p.name === MAIN;
  const rate = usePlanRate();
  const own = notes?.notes[p.name] ?? { general: [], repo: [] };
  const changed = p.source !== "builtin" || !!p.base;
  return (
    <div className="tm-pane">
      <div className="tm-head">
        <button type="button" className="tm-face-btn" onClick={onAvatar} aria-label={`Change @${p.name}'s avatar`} title="Change avatar"><TeammateAvatar name={p.name} big /></button>
        <h3>{p.role} <span className="tm-handle mono">@{p.name}</span></h3>
        <span className="spacer" />
        <button className="btn small" onClick={onAvatar}>Change avatar</button>
        {p.source === "builtin" ? (
          <button className="btn small" onClick={onEdit} title="Make your own version of this built-in, for all boards or this board">Copy to customise</button>
        ) : (
          <button className="btn small" onClick={onEdit}>Edit</button>
        )}
        {changed && p.base && <button className="btn small ghost" onClick={onDelete} title={resetTitle(p)}>Reset</button>}
        {changed && !p.base && <button className="btn small ghost danger" onClick={onDelete}>Delete</button>}
        {!main && <button className="btn small primary" onClick={onStart} title={startHint}>Start huddle with @{p.name}</button>}
      </div>
      {!main && <div className="tm-hint">{startHint}</div>}
      <div className="tm-meta">{metaText(p)}</div>
      <div>
        <div className="tm-fld">Prompt</div>
        <div className="tm-prompt">{p.prompt}</div>
      </div>
      {!main && (
        <div>
          <div className="tm-fld">Notes <span className="tm-hint">(added to every new @{p.name}, past the first {notes?.cap ?? 30} per column they stop)</span></div>
          {!notes ? <span className="muted small">Loading…</span> : (
            <div className="hn-cols">
              {(["general", "repo"] as const).map((scope) => (
                <NotesColumn key={scope} title={scope === "general" ? "All repos" : `This repo · ${slug}`} notes={own[scope]} cap={notes.cap} onSave={(list) => onSaveNotes(scope, list)} />
              ))}
            </div>
          )}
        </div>
      )}
      <div>
        <div className="tm-fld">Recent huddles {usage?.huddles ? <span className="tm-hint">({plural(usage.huddles, "huddle")}{aboutPct(usage.costUsd, rate) ? `, ${aboutPct(usage.costUsd, rate)} of a 5-hour window in all` : ""})</span> : null}</div>
        {!usage?.recent.length ? <span className="muted small">Not in a huddle yet.</span> : (
          <ul className="tm-recent">
            {usage.recent.map((r) => {
              const here = r.board === slug;
              const label = r.title ?? r.ticket;
              return (
                <li key={`${r.board}/${r.huddle}`}>
                  {here && onOpenHuddle ? <button className="link-btn" onClick={() => onOpenHuddle(r.ticket, r.huddle)} title="Open this huddle">{label}</button> : <span>{label}</span>}
                  {!here && <span className="tm-hint"> · {r.board}</span>}
                  <span className="tm-hint"> · <time dateTime={r.at} title={fullTime(r.at)}>{timeAgo(r.at)}</time>{aboutPct(r.costUsd, rate) ? ` · ${aboutPct(r.costUsd, rate)}` : ""}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Add a teammate or change one; saved for all boards (default) or this board only. */
function TeammateEditor({ slug, boardName, draft: initial, isNew, scope: initialScope, current, onCancel, onSaved, onDirty }: {
  slug: string;
  boardName: string;
  draft: Draft;
  isNew: boolean;
  scope: Level;
  /** The teammate as it is now (null: a new one). */
  current: HuddlePreset | null;
  onCancel: () => void;
  onSaved: (p: HuddlePreset, scope: Level) => void;
  /** Whether the form differs from what it opened with. */
  onDirty?: (dirty: boolean) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [scope, setScope] = useState<Level>(initialScope);
  const dirty = scope !== initialScope || JSON.stringify(draft) !== JSON.stringify(initial);
  useEffect(() => { onDirty?.(dirty); }, [dirty]);
  const blocker = !draft.name.trim() ? "Add a handle to save." : !draft.prompt.trim() ? "Add a prompt to save." : null;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const main = draft.name === MAIN;
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      onSaved(await api.saveHuddlePreset(slug, draft, scope), scope);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const scopeNote = scope === "global" && current?.source === "board"
    ? `Replaces this board's own version; other boards keep theirs.`
    : scope === "board" ? `Only ${boardName} uses this version.` : "Every board uses it unless a board has its own version.";
  return (
    <div className="tm-pane tm-edit form" onKeyDown={noSubmit}>
      <div className="tm-head">
        {draft.name ? <TeammateAvatar name={draft.name} big /> : <span className="tm-av big" aria-hidden>+</span>}
        <h3>{isNew ? "New teammate" : current?.source === "builtin" ? `Customise @${draft.name}` : `Edit @${draft.name}`}</h3>
      </div>
      <div className="row two">
        <label>
          <span>Handle<span className="req" aria-hidden>*</span></span>
          <input className="mono" value={draft.name} onChange={(e) => set({ name: e.target.value })} disabled={!isNew} placeholder="a11y" spellCheck={false} autoFocus={isNew}
            aria-required="true" autoCapitalize="off" autoCorrect="off" autoComplete="off" />
        </label>
        <label>
          Label
          <input value={draft.role} onChange={(e) => set({ role: e.target.value })} placeholder="Accessibility tester" />
        </label>
      </div>
      <label>
        <span>Prompt<span className="req" aria-hidden>*</span></span>
        <textarea aria-required="true" rows={4} value={draft.prompt} onChange={(e) => set({ prompt: e.target.value })} placeholder="What this teammate does in a huddle: what to look at, how to report." />
      </label>
      {main ? (
        <span className="muted small">@main is the ticket's own Claude: only its label, mode and prompt apply.</span>
      ) : (
        <div className="row two">
          <label>
            Model
            <Select ariaLabel="Model" value={draft.model ?? ""} onChange={(v) => set({ model: v || null })}
              options={[{ value: "", label: "Board default" }, ...modelOptions(draft.model)]} />
          </label>
          <label>
            Files
            <Select ariaLabel="Files" value={draft.canEdit ? "change" : "read"}
              onChange={(v) => set(v === "change" ? { canEdit: true, workspace: "own" } : { canEdit: false, workspace: "shared" })}
              options={[
                { value: "read", label: "Reads only", hint: "for reviews: looks, doesn't change" },
                { value: "change", label: "Changes files", hint: "in its own copy of the folder; hands the changes in" },
              ]} />
          </label>
        </div>
      )}
      <div className="row two">
        <label>
          Wakes
          <Select ariaLabel="Mode" value={draft.mode} onChange={(v) => set({ mode: v })}
            options={[{ value: "tagged", label: "When @mentioned", hint: "sleeps until tagged" }, { value: "monitor", label: "On every message", hint: "reads everything" }]} />
        </label>
        {!main && (
          <div className="hp-checks">
            <label className="check-row"><input type="checkbox" checked={draft.lead} onChange={(e) => set({ lead: e.target.checked })} /> Lead (can add teammates)</label>
          </div>
        )}
      </div>
      <div className="tm-scope">
        <span className="small">Use on</span>
        <div className="segmented" role="radiogroup" aria-label="Use on">
          {([["global", "All boards"], ["board", "This board"]] as const).map(([v, label]) => (
            <button key={v} type="button" role="radio" aria-checked={scope === v} className={scope === v ? "on" : undefined} onClick={() => setScope(v)}>{label}</button>
          ))}
        </div>
        <span className="muted small">{scopeNote}</span>
      </div>
      <FormError>{err}</FormError>
      <div className="form-actions">
        {blocker && !busy ? <span className="why-off tm-why">{blocker}</span> : <div className="spacer" />}
        <button type="button" className="btn ghost small" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn primary small" onClick={save} disabled={busy || !!blocker} title={blocker ?? undefined}>
          {busy ? "Saving…" : isNew ? "Add teammate" : "Save teammate"}
        </button>
      </div>
    </div>
  );
}

const today = () => new Date().toISOString().slice(0, 10);
const shortDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const noteSource = (n: HuddleNote) => [n.by === "you" ? "by you" : `from @${n.by}`, n.date && shortDate(n.date)].filter(Boolean).join(", ");

/** One notes file (all repos, or this repo): newest first; past the cap the oldest stop going into instructions. */
export function NotesColumn({ title, notes, cap, onSave }: { title: string; notes: HuddleNote[]; cap: number; onSave: (list: HuddleNote[]) => Promise<boolean> }) {
  /** The line being edited (index; -1: a new one at the top) and its text. */
  const [edit, setEdit] = useState<{ at: number; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (list: HuddleNote[]) => {
    setBusy(true);
    const ok = await onSave(list);
    setBusy(false);
    if (ok) setEdit(null);
    return ok;
  };
  const commit = () => {
    if (!edit) return;
    const text = edit.text.trim();
    if (!text) return setEdit(null);
    if (edit.at < 0) return save([{ text, by: "you", date: today(), huddle: null }, ...notes]);
    if (text === notes[edit.at].text) return setEdit(null);
    save(notes.map((n, i) => (i === edit.at ? { ...n, text } : n)));
  };
  const input = (
    <input value={edit?.text ?? ""} autoFocus disabled={busy} maxLength={400} aria-label="Note" placeholder="A rule, e.g. Give every bug a repro command."
      onChange={(e) => setEdit((x) => x && { ...x, text: e.target.value })} onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); commit(); }
        if (e.key === "Escape") { e.stopPropagation(); setEdit(null); }
      }} />
  );
  return (
    <div className="hn-col">
      <div className="hn-col-head">
        <h4>{title}</h4>
        <span className={`hn-cap${notes.length > cap ? " over" : ""}`}>{notes.length} / {cap} lines</span>
        <span className="spacer" />
        {!edit && <button type="button" className="btn small ghost link" onClick={() => setEdit({ at: -1, text: "" })} disabled={busy}>+ Add note</button>}
      </div>
      {edit?.at === -1 && <div className="hn-edit">{input}</div>}
      {!notes.length && edit?.at !== -1 && <span className="muted small">No notes yet.</span>}
      <ul>
        {notes.map((n, i) => (
          <li key={i} className={i >= cap ? "past-cap" : undefined} title={i >= cap ? "Past the cap: not added to instructions" : undefined}>
            {edit?.at === i ? input : (
              <>
                <span className="hn-text">{n.text}</span> <span className="hn-src">{noteSource(n)}</span>
                <span className="hn-acts">
                  <button type="button" className="link-btn" onClick={() => setEdit({ at: i, text: n.text })} disabled={busy || !!edit}>edit</button>
                  <button type="button" className="link-btn danger" disabled={busy || !!edit}
                    onClick={async () => {
                      const before = notes;
                      if (await save(notes.filter((_, j) => j !== i))) toast("Note deleted", { action: { label: "Undo", run: () => { void onSave(before); } } });
                    }}
                    aria-label={`Delete note: ${n.text}`}>delete</button>
                </span>
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
