// "Your AIs" in Team → Defaults: one short list. A closed row says what the AI is set to, how many teammates use it and its
// usage; a badge only when something needs the user. An open one has the model and effort, Claude's credit and accounts,
// the version, and Remove. The AIs that aren't here wait behind "Add an AI".
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronRightIcon, PlusIcon, RefreshIcon } from "../../components/icons";
import { Select } from "../../components/Select";
import { dismissToast, toast } from "../../components/toast";
import { noListYet, providerInfo, reloadProviders, setProviders, useProviders, useWantUsage } from "../../hooks/useProviders";
import { useAiTools } from "../../hooks/useAiTools";
import { useNow } from "../../hooks/useNow";
import { usePlanTotals } from "../../hooks/usePlanTotals";
import { aiEfforts, aiModelLabel, aiModelOptions, boardAiEffort, boardAiModel, defaultAiModel } from "../../lib/aiModels";
import { api, type Profile } from "../../lib/api";
import type { AiTool } from "../../lib/api/types/aiTools";
import type { AiRemoved, ProviderInfo } from "../../lib/api/types/providers";
import type { BoardTeammate } from "../../lib/api/types/teammates";
import { hostKind } from "../../lib/host";
import { AI_NAMES, EFFORTS, modelOptions, PROVIDERS, type ProviderId } from "../../lib/models";
import { timeAgo } from "../../lib/time";
import { overPage } from "../ticket/CarrySheet";
import { plural } from "../team/teamPageText";
import { claudeWait } from "../usage/planRows";
import { usageTone } from "../usage/usage";
import { AddAi } from "./AddAi";
import { undoneText } from "./aiRemovalText";
import { aiState, aiWindows, planName, usageLine, usageWarning } from "./aiSettingsText";
import type { OtherAi } from "./AiSection";
import { AiVersion } from "./AiVersion";
import { ClaudeAccounts } from "./ClaudeAccounts";
import { RemoveAi } from "./RemoveAi";
import { Group, HeadAction, Row } from "./settingsParts";
import type { BoardForm } from "./useBoardForm";

/** The plan's windows as one bar (the fullest) and their numbers. */
function Usage({ info }: { info: ProviderInfo | null }) {
  const windows = aiWindows(info);
  if (!windows.length) return null;
  const top = windows.reduce((a, b) => (b.percent > a.percent ? b : a));
  return (
    <span className="bset-ai-use">
      <span className="usage-bar bset-bar" aria-hidden="true"><i className={usageTone(top.percent)} style={{ width: `${Math.min(100, top.percent)}%` }} /></span>
      {windows.map((w) => `${w.label} ${w.percent}%`).join(" · ")}
    </span>
  );
}

function AiRow({ id, info, tool, model, users, open, onToggle, last, onRemove, children }: {
  id: ProviderId;
  info: ProviderInfo | null;
  tool: AiTool | null;
  /** The model it is set to, by name. */
  model: string;
  /** How many teammates run on it; null while the team loads. */
  users: number | null;
  open: boolean;
  onToggle: () => void;
  /** No other AI works here. */
  last: boolean;
  onRemove: () => void;
  children: ReactNode;
}) {
  const at = useId();
  const name = AI_NAMES[id];
  const state = aiState(info, name, hostKind() === "mac");
  const totals = usePlanTotals();
  const now = useNow();
  const claude = id === "claude" && !!info?.installed && info.signedIn !== false;
  const warning = usageWarning(info, now, claude && totals?.fullUntil !== undefined ? claudeWait(totals, now) : undefined);
  const working = tool?.update?.state === "updating" || tool?.update?.state === "waiting";
  const plan = planName(info);
  const bare = !aiWindows(info).length && usageLine(info);
  return (
    <div className={`bset-yai${open ? " open" : ""}`} data-ai={id}>
      <button type="button" className="bset-yai-head" aria-expanded={open} aria-controls={open ? at : undefined} onClick={onToggle}>
        <span className="bset-yai-t">
          <span className="bset-yai-n"><b>{name}</b>
            {state.tone !== "ok" ? <span className={`badge ai-state ${state.tone}`}>{state.label}</span>
              : !open && tool?.updateAvailable && !working && <span className="badge bset-ai-new">Update ready</span>}
          </span>
          <small>{model}{users !== null && ` · ${users ? plural(users, "teammate") : "no teammate uses it"}`}</small>
        </span>
        <Usage info={info} />
        <ChevronRightIcon size={16} className="icon bset-yai-chev" aria-hidden />
      </button>
      {open && (
        <div id={at} className="bset-yai-in">
          {(warning || state.hint || bare) && (
            <div className="bset-yai-say">
              {warning && <span className="ai-warn">{warning}</span>}
              {state.hint && <span>{state.hint}</span>}
              {bare && <span>{bare}</span>}
            </div>
          )}
          {children}
          <div className="bset-yai-foot">
            <AiVersion tool={tool} plan={bare ? null : plan}>
              <button type="button" className="btn ghost danger-text" disabled={last} aria-describedby={last ? `${at}-why` : undefined} aria-label={`Remove ${name}`} onClick={onRemove}>Remove</button>
            </AiVersion>
            {last && <small id={`${at}-why`} className="bset-row-help">{name} is the only AI that works here. Add another one before you remove it.</small>}
          </div>
        </div>
      )}
    </div>
  );
}

const MODEL_HELP = "For its teammates without a model of their own, from their next run.";

export function YourAis({ slug, f, named, shared, defaults, mates, openAccounts, onAddTeammate }: {
  slug: string;
  f: BoardForm;
  /** The AIs these settings name. */
  named: ProviderId[];
  /** The settings of all boards, not one board's own. */
  shared: boolean;
  defaults: Partial<Profile>;
  /** Everyone on the team; null while it loads. */
  mates: BoardTeammate[] | null;
  /** Opens Claude's row with its accounts, and scrolls there. */
  openAccounts?: boolean;
  onAddTeammate?: () => void;
}) {
  const list = useProviders();
  const noList = noListYet(list);
  const tools = useAiTools();
  const checkedAt = tools?.map((t) => t.checkedAt ?? "").sort().at(-1);
  useWantUsage();
  const [open, setOpen] = useState<ProviderId | null>(openAccounts ? "claude" : null);
  const [removing, setRemoving] = useState<ProviderId | null>(null);
  const [adding, setAdding] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkErr, setCheckErr] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // The message whose Undo still counts, per AI: adding the AI back ends it.
  const undoable = useRef(new Map<ProviderId, number>());
  const addButton = useRef<HTMLButtonElement>(null);
  const check = async () => {
    setChecking(true);
    setCheckErr(null);
    try {
      setProviders(await api.refreshProviders());
    } catch (e) {
      setCheckErr((e as Error).message || "Couldn't check right now.");
    } finally {
      setChecking(false);
    }
  };

  const uses = (id: ProviderId) => mates?.filter((m) => m.runsOn.ai === id).length ?? 0;
  // On this computer, or something here still uses it: it stays until the user removes it.
  const yours = PROVIDERS.filter((id) => {
    const p = providerInfo(list, id);
    return !p?.removed && (!!p?.installed || uses(id) > 0 || named.includes(id));
  });
  const others = PROVIDERS.filter((id) => !yours.includes(id));
  const works = (list ?? []).filter((p) => p.installed && p.signedIn !== false && !p.removed);

  // Again when the teammates come in: they add a group above it.
  const ready = !noList && !!mates;
  useEffect(() => { if (openAccounts && !noList) box.current?.querySelector('[data-ai="claude"]')?.scrollIntoView({ block: "start" }); }, [openAccounts, noList, ready]);

  const undo = (r: AiRemoved) => void api.undoRemoveAi(slug, r.id).then(({ restored }) => {
    reloadProviders();
    const kept = undoneText(restored.name, restored.desksKept.length, restored.stayDeleted);
    if (kept) toast(kept);
  }, (e: Error) => toast(e.message, { tone: "error" }));
  const removed = (r: AiRemoved) => {
    setRemoving(null);
    setOpen(null);
    reloadProviders();
    // Its row is gone, and with it the button the window came from.
    setTimeout(() => addButton.current?.focus({ preventScroll: true }));
    // A later removal ends the earlier one's Undo, as on the server.
    for (const t of undoable.current.values()) dismissToast(t);
    undoable.current.clear();
    // Shorter than the 10 s after which the work goes on with who took it.
    undoable.current.set(r.ai, toast(`${r.name} was removed from all boards`, { ms: 8000, action: { label: "Undo", run: () => undo(r) } }));
  };
  const added = (a: { ai: ProviderId; name: string; hasTeammate: boolean }) => {
    setAdding(false);
    const old = undoable.current.get(a.ai);
    if (old !== undefined) dismissToast(old);
    reloadProviders();
    toast(<>{a.name} is added.{a.hasTeammate ? "" : " No teammate runs on it yet."}</>, { tone: "ok", ...(!a.hasTeammate && onAddTeammate ? { action: { label: "Add teammate", run: onAddTeammate } } : {}) });
  };

  const inherit = (value: string | null | undefined, fallback: string) => shared ? fallback : `Same as all boards (${value || fallback})`;
  const fields = (id: ProviderId, info: ProviderInfo | null) => {
    const fresh = info?.newModels?.length ? `New: ${info.newModels.join(", ")}. ` : "";
    const row = (children: ReactNode) => <Row label="Model and effort" help={fresh + MODEL_HELP}><div className="bset-pair">{children}</div></Row>;
    if (id === "claude") return <>
      {row(<>
        <Select ariaLabel="Claude model" value={f.model} onChange={f.setModel}
          options={[{ value: "", label: inherit(defaults.model, f.claudeModel || "Claude default"), hint: "follows ~/.claude/settings.json" }, ...modelOptions(f.model || null)]} />
        <Select ariaLabel="Claude effort" className="bset-eff" value={f.effort} onChange={f.setEffort}
          options={[{ value: "", label: inherit(defaults.effort, "Default effort") }, ...EFFORTS.map((e) => ({ value: e, label: e }))]} />
      </>)}
      <ClaudeAccounts startOpen={openAccounts} />
    </>;
    const v = f.aiDefaults[id as OtherAi], def = defaultAiModel(info), name = AI_NAMES[id];
    const put = (patch: Partial<{ model: string; effort: string }>) => f.setAiDefaults({ ...f.aiDefaults, [id]: { ...v, ...patch } });
    return row(<>
      <Select ariaLabel={`${name} model`} value={v.model} onChange={(model) => put({ model })}
        options={[{ value: "", label: inherit(boardAiModel(defaults, id as OtherAi), def ? aiModelLabel(id, def, info) : `${name} default`) }, ...aiModelOptions(id, info, v.model || null)]} />
      <Select ariaLabel={`${name} effort`} className="bset-eff" value={v.effort} onChange={(effort) => put({ effort })}
        options={[{ value: "", label: inherit(boardAiEffort(defaults, id as OtherAi), "Default effort") },
          ...aiEfforts(id, info, v.model || (!shared && boardAiModel(defaults, id as OtherAi)) || def).map((e) => ({ value: e, label: e }))]} />
    </>);
  };
  /** The model in the row's second line: this form's choice, else what it follows. */
  const modelOf = (id: ProviderId, info: ProviderInfo | null): string => {
    const set = id === "claude" ? f.model || (!shared && defaults.model) || f.claudeModel
      : f.aiDefaults[id as OtherAi].model || (!shared && boardAiModel(defaults, id as OtherAi)) || defaultAiModel(info);
    return set ? aiModelLabel(id, set, info) : `${AI_NAMES[id]} default`;
  };

  return (
    <Group title="Your AIs" action={<span className="bset-checked">
      {checkedAt && <span>Checked {timeAgo(checkedAt)}</span>}
      <HeadAction onClick={() => void check()} disabled={checking} icon={<RefreshIcon size={12} aria-hidden />}>{checking ? "Checking…" : "Check again"}</HeadAction>
    </span>}>
      <div ref={box}>
        {checkErr && <p className="field-error bset-yai-say" role="alert">{checkErr}</p>}
        {noList ? <p className="bset-yai-say" role="status">{noList === "checking" ? "Looking for your AIs…" : "Couldn't check which AIs are here."}</p> : <>
          {yours.map((id) => {
            const info = providerInfo(list, id);
            return (
              <AiRow key={id} id={id} info={info} tool={tools?.find((t) => t.id === id) ?? null} model={modelOf(id, info)} users={mates && uses(id)}
                open={open === id} onToggle={() => setOpen(open === id ? null : id)} last={!works.some((p) => p.id !== id)} onRemove={() => setRemoving(id)}>
                {fields(id, info)}
              </AiRow>
            );
          })}
          <button ref={addButton} type="button" className="bset-yai-add" onClick={() => setAdding(true)}><PlusIcon size={16} aria-hidden />Add an AI</button>
        </>}
      </div>
      {/* Over the page, and their own submits stay out of the settings form around this list. */}
      {removing && overPage(<div onSubmit={(e) => e.stopPropagation()}>
        <RemoveAi slug={slug} ai={removing} app={tools?.find((t) => t.id === removing)?.app ?? null} signedIn={!!providerInfo(list, removing)?.signedIn} onRemoved={removed} onClose={() => setRemoving(null)} />
      </div>)}
      {adding && overPage(<div onSubmit={(e) => e.stopPropagation()}><AddAi slug={slug} list={list} ais={others} onAdded={added} onClose={() => setAdding(false)} /></div>)}
    </Group>
  );
}
