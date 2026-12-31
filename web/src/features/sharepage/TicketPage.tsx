import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { onLost, onReconnect, subscribe, type ShareMe } from "../../lib/api";
import { boardDown } from "../../lib/boardDown";
import { LookOnly } from "../../lib/lookOnly";
import { useViewportFit } from "../../lib/sheet";
import { useBackEntry } from "../../app/backEntry";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ChevronDownIcon, ChevronLeftIcon, DoorIcon, Logo, PenIcon, WarnIcon } from "../../components/icons";
import { MenuSheet } from "../../components/MenuSheet";
import { Modal, ModalCancel } from "../../components/Modal";
import { tapFailed } from "../../components/tapFailed";
import { toast } from "../../components/toast";
import { DeletedMark } from "../../components/DeletedMark";
import { authorName, BotNames, type OwnerNames } from "../../hooks/botNames";
import { usePhone } from "../../hooks/usePhone";
import { deskWho } from "../ticket/deskView";
import { Changes, useTicketDiff } from "../files/Changes";
import { FileLinksProvider } from "../files/FileViewer";
import { Outputs } from "../files/Outputs";
import { useHuddle } from "../huddle/huddle";
import { PersonFace } from "../share/PersonFace";
import { useMessageList } from "../share/useShareActions";
import { TeammateAvatar } from "../team/Team";
import { DeskName } from "../ticket/DeskName";
import { UsagePanel, useTicketUsage } from "../usage/UsagePanel";
import type { SharedTicket, ShareClient } from "./api";
import { LoadingScreen } from "./DoorScreens";
import { NAME_MAX, NO_ALERTS, nameProblem, passesOn, stateNow, titleOf } from "./pageText";
import { SharedChat, type Say } from "./SharedChat";
import { SharedHuddle } from "./SharedHuddle";
import { SharedTasks } from "./SharedTasks";
import { TicketDetails } from "./TicketDetails";
import { useShareTickets } from "./useShareTickets";

type Tab = "chat" | "tasks" | "huddle" | "changes" | "outputs" | "usage";
const TAB: Record<Tab, string> = { chat: "Chat", tasks: "Tasks", huddle: "Huddle", changes: "Changes", outputs: "Outputs", usage: "Usage" };
const HERE_MS = 60_000;
const none = () => {};

const quietNames = (tickets: SharedTicket[]): OwnerNames => {
  const names: Record<string, string> = Object.assign({}, ...tickets.map((t) => t.names ?? {}));
  const gone: Record<string, string> = Object.assign({}, ...tickets.map((t) => t.gone ?? {}));
  return Object.assign((id: string, known?: boolean) => names[id] ?? (/^[a-f0-9]{32}$/.test(id) ? (known ? "" : "teammate") : known ? "" : id), { deleted: (id: string) => gone[id] });
};

/** While someone is in: the ticket with its tabs, for reading, and a box to write to the owner. */
export function TicketPage({ sid, api, me: my, onMe }: { sid: string; api: ShareClient; me: ShareMe; onMe: (me: ShareMe) => void }) {
  const phone = usePhone();
  const slug = my.ticket?.profile ?? "";
  const id = my.ticket?.id ?? "";
  const owner = my.owner?.name ?? "The owner";
  const me = my.me ?? { id: "", name: "You", color: 0, auto: false };
  const { ticket: root, tasks, error, reload } = useShareTickets(api, slug, id);
  const list = useMessageList(`share:${sid}`, api.messages, () => true);
  const off = useOffline();
  const [taskId, setTaskId] = useState<string | null>(null);
  const task = taskId ? tasks.find((t) => t.id === taskId) ?? null : null;
  const [tab, setTab] = useState<Tab>("chat");
  const page = useRef<HTMLDivElement>(null);
  useViewportFit(page, phone);
  useHere(api, off);
  const unread = useUnread(slug, id, me.id);
  useEffect(() => { document.title = titleOf(root?.title ?? null, unread); }, [root?.title, unread]);

  const closeTask = useCallback(() => {
    const was = taskId;
    setTaskId(null);
    setTab("tasks");
    requestAnimationFrame(() => page.current?.querySelector<HTMLElement>(`[data-task="${was}"]`)?.focus());
  }, [taskId]);
  useBackEntry(!!task, closeTask);
  const names = useMemo(() => quietNames([...tasks, ...(root ? [root] : [])]), [root, tasks]);

  if (!root) {
    return error
      ? <main className="door"><div className="door-card" role="alert"><h1>Couldn't load the ticket</h1><p>{error}</p><button type="button" className="btn primary" onClick={reload}>Try again</button></div></main>
      : <LoadingScreen />;
  }
  const say: Say = { client: api, list, me, off, draftKey: `ckanban.share-draft:${sid}`, helloKey: `ckanban.share-hello:${sid}` };
  const shown = task ?? root;
  return (
    <LookOnly.Provider value={owner}>
      <BotNames.Provider value={names}>
        <div className="shp-page" ref={page}>
          {!phone && (
            <header className="shp-top">
              <Logo size={22} /> <b>ckanban</b> <span className="muted">Shared by {owner}</span>
              <span className="spacer" />
              <Me me={me} api={api} owner={owner} onMe={onMe} phone={false} />
            </header>
          )}
          <TicketView key={shown.id} slug={slug} ticket={shown} feature={root} tasks={task ? [] : tasks} tab={tab} onTab={setTab} auto={!!me.auto} owner={owner} ownerHere={!!my.owner?.here && !off} phone={phone}
            say={task ? null : say} onOpenTask={(t) => { setTaskId(t); setTab("chat"); }} onBack={task ? closeTask : undefined} onMain={() => { setTaskId(null); setTab("chat"); }}
            me={phone ? <Me me={me} api={api} owner={owner} onMe={onMe} phone /> : null} off={off} />
        </div>
      </BotNames.Provider>
    </LookOnly.Provider>
  );
}

function TicketView({ slug, ticket, feature, tasks, tab, onTab, auto, owner, ownerHere, phone, say, onOpenTask, onBack, onMain, me, off }: {
  slug: string; ticket: SharedTicket; feature: SharedTicket; tasks: SharedTicket[]; tab: Tab; onTab: (t: Tab) => void; auto: boolean; owner: string; ownerHere: boolean; phone: boolean;
  say: Say | null; onOpenTask: (id: string) => void; onBack?: () => void; onMain: () => void; me: React.ReactNode; off: boolean;
}) {
  const isTask = ticket.id !== feature.id;
  const box = useRef<HTMLDivElement>(null);
  const [details, setDetails] = useState(false);
  const [focus, setFocus] = useState<{ name: string; n: number } | null>(null);
  const [huddleId, setHuddleId] = useState<string | null>(null);
  const names = quietNames([ticket.names ? ticket : feature]);
  const mateOf = (t: SharedTicket) => deskWho(t, "claude") || null;
  const mate = mateOf(ticket);
  const handle = mate ? names(mate) : null;
  const ai = mate && handle ? authorName(names, mate) : "the AI teammate";
  const diff = useTicketDiff(slug, ticket);
  const huddles = useHuddle(slug, ticket.id, huddleId);
  const usage = useTicketUsage(slug, ticket.id);
  const spent = !!usage.usage?.runs.length;
  const tabs: Tab[] = ["chat", ...(tasks.length ? ["tasks" as const] : []), ...(huddles.list.length ? ["huddle" as const] : []), ...(diff.none ? [] : ["changes" as const]), "outputs", ...(spent ? ["usage" as const] : [])];
  const at = tabs.includes(tab) ? tab : "chat";
  const state = stateNow(ticket);
  const showFile = (name: string) => { setFocus((f) => ({ name, n: (f?.n ?? 0) + 1 })); onTab("outputs"); };
  const detail = <TicketDetails ticket={ticket} owner={owner} part={isTask ? feature.title : undefined} />;
  const withOwner = <span className="shp-with"><PersonFace name={owner} color="owner" size={20} here={ownerHere} /> With {owner}<span className="sr-only">{ownerHere ? ", here now" : ", not here now"}</span></span>;

  const hello = !isTask && (
    <p>You are on <b>{owner}'s</b> ticket with <b>{ai}</b>{handle ? `, ${owner}'s AI teammate` : ""}. You see this ticket as {owner} does, and {passesOn(auto, owner, ai)}. {NO_ALERTS}</p>
  );
  const foot = isTask && (
    <div className="shp-foot"><span>Something to say about this task? Write it in the main chat.</span><button type="button" className="btn" onClick={onMain}>Open the main chat</button></div>
  );
  const chat = (
    <SharedChat slug={slug} ticket={ticket} mate={mate} ai={ai} owner={owner} phone={phone} say={say} onOutput={showFile} hello={hello} foot={foot} />
  );

  return (
    <DeskName.Provider value={handle}>
      <header className="shp-head">
        {onBack && phone && <button type="button" className="shp-back-icon" onClick={onBack} aria-label="Back to the tasks"><ChevronLeftIcon size={20} aria-hidden /></button>}
        <div className="shp-head-main">
          {onBack && !phone && <button type="button" className="shp-back" onClick={onBack}><ChevronLeftIcon size={16} aria-hidden /> Back to the tasks</button>}
          {phone ? <h1><button type="button" className="shp-title" onClick={() => setDetails(true)} aria-haspopup="dialog">{ticket.title}<span className="sr-only">, ticket details</span></button></h1> : <h1>{ticket.title}</h1>}
          <div className="shp-facts">
            {phone ? <span className={`shp-state ${state.tone}`}><i aria-hidden />{handle && !tasks.length && !isTask ? <>{ai}<DeletedMark who={mate} /> · {state.text}</> : state.text}</span>
              : <>{mate && <span className="shp-mate"><TeammateAvatar name={mate} size={26} /> {ai}<DeletedMark who={mate} /></span>}<span className={`badge ${state.tone}`}>{state.text}</span></>}
            {withOwner}
          </div>
        </div>
        {me}
      </header>
      <Tabs tabs={tabs} at={at} onPick={(t) => { setFocus(null); onTab(t); }} files={diff.diff?.files?.length ?? 0} />
      {off && <div className="shp-off" role="status"><WarnIcon size={16} aria-hidden /> <span>{owner}'s computer is asleep or offline. You can still read; this page connects again by itself.</span></div>}
      <div className="shp-body" ref={box}>
        <FileLinksProvider slug={slug} ticketId={ticket.id} back={TAB[at]} view={at} panel={box}>
          <main className="panel-main shp-main" id="shp-panel" role="tabpanel" aria-labelledby={`shp-tab-${at}`}>
            {at === "chat" ? chat
              : at === "tasks" ? <SharedTasks slug={slug} id={ticket.id} tasks={tasks} owner={owner} mate={mateOf} onOpen={onOpenTask} />
              : at === "huddle" ? <SharedHuddle slug={slug} state={huddles} picked={huddleId} onPick={setHuddleId} onChat={() => onTab("chat")} />
              : at === "changes" ? <Changes slug={slug} ticket={ticket} state={diff} onSent={none} onError={none} />
              : at === "outputs" ? <div className="panel-scroll panel-outputs shp-outputs"><Outputs key={focus?.n ?? 0} slug={slug} ticket={ticket} focus={focus?.name} fromChat onBackToChat={() => { setFocus(null); onTab("chat"); }} /></div>
              : <div className="panel-scroll panel-usage"><UsagePanel usage={usage.usage} error={usage.error} onRetry={usage.reload} ai={ticket.provider ?? undefined} /></div>}
          </main>
        </FileLinksProvider>
        {!phone && <aside className="shp-aside" aria-label="Ticket details"><div className="shp-aside-head">Ticket details</div>{detail}</aside>}
      </div>
      {phone && details && <Modal title="Ticket details" onClose={() => setDetails(false)} focusDialog>{detail}</Modal>}
    </DeskName.Provider>
  );
}

function Tabs({ tabs, at, onPick, files }: { tabs: Tab[]; at: Tab; onPick: (t: Tab) => void; files: number }) {
  const row = useRef<HTMLDivElement>(null);
  return (
    <div className="tabs shp-tabs" role="tablist" aria-label="Ticket" ref={row} onKeyDown={(e) => {
      const by = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!by) return;
      e.preventDefault();
      const next = tabs[(tabs.indexOf(at) + by + tabs.length) % tabs.length];
      onPick(next);
      requestAnimationFrame(() => row.current?.querySelector<HTMLElement>(`#shp-tab-${next}`)?.focus());
    }}>
      {tabs.map((t) => (
        <button key={t} type="button" id={`shp-tab-${t}`} role="tab" aria-selected={t === at} aria-controls="shp-panel" tabIndex={t === at ? 0 : -1} className={t === at ? "active" : ""} onClick={() => onPick(t)}>
          {TAB[t]}{t === "changes" && files > 0 && <span className="shp-count">{files}</span>}
        </button>
      ))}
    </div>
  );
}

/** The reader's own name, with what they can do about it. */
function Me({ me, api, owner, onMe, phone }: { me: { id: string; name: string; color: number }; api: ShareClient; owner: string; onMe: (me: ShareMe) => void; phone: boolean }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState<"name" | "leave" | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const shut = () => { setOpen(false); button.current?.focus(); };
  useEffect(() => {
    if (!open) return;
    wrap.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const away = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const pick = (what: "name" | "leave") => { setOpen(false); setNow(what); };
  return (
    <div className="shp-me" ref={wrap} onKeyDown={(e) => {
      if (!open) return;
      if (e.key === "Escape") { e.preventDefault(); shut(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]")];
        items[(items.indexOf(document.activeElement as HTMLElement) + 1) % items.length]?.focus();
      }
    }}>
      <button ref={button} type="button" className={phone ? "shp-me-face" : "shp-me-btn"} aria-haspopup="menu" aria-expanded={open} aria-label={`You are ${me.name}`} onClick={() => setOpen(!open)}>
        <PersonFace name={me.name} color={me.color} size={28} />{!phone && <><span className="shp-me-name">{me.name}</span><ChevronDownIcon size={14} aria-hidden /></>}
      </button>
      {open && (
        <MenuSheet onClose={shut}>
          <div className="inbox-menu shp-menu" role="menu" aria-label="You">
            <div className="shp-menu-head" role="presentation">You are here as {me.name}</div>
            <button type="button" role="menuitem" className="menu-item" onClick={() => pick("name")}><span className="menu-icon" aria-hidden><PenIcon size={16} /></span><span className="menu-label">Change your name</span></button>
            <button type="button" role="menuitem" className="menu-item" onClick={() => pick("leave")}><span className="menu-icon" aria-hidden><DoorIcon size={16} /></span><span className="menu-label">Leave this ticket</span></button>
          </div>
        </MenuSheet>
      )}
      {now === "name" && <Rename name={me.name} owner={owner} onClose={() => { setNow(null); button.current?.focus(); }} save={async (n) => onMe(await api.rename(n))} />}
      {now === "leave" && (
        <ConfirmDialog title="Leave this ticket?" confirmLabel="Leave" busyLabel="Leaving…" onCancel={() => { setNow(null); button.current?.focus(); }}
          onConfirm={async () => { try { onMe(await api.leave()); } catch (e) { setNow(null); tapFailed(e, "leave"); } }}>
          <p>To come back, open the link again. {owner} lets you in once more.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

function Rename({ name: before, owner, save, onClose }: { name: string; owner: string; save: (name: string) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState(before);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  return (
    <Modal title="Change your name" onClose={onClose}>
      <form className="form" noValidate onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const wrong = nameProblem(name, owner);
        if (wrong) { setError(wrong); return field.current?.focus(); }
        setBusy(true);
        try { await save(name.trim()); toast("Name changed", { tone: "ok" }); onClose(); } catch (x) { setBusy(false); setError((x as Error).message); field.current?.focus(); }
      }}>
        <label className="field"><span className="field-label">Your name</span>
          <input ref={field} autoFocus value={name} maxLength={NAME_MAX} autoComplete="given-name" onChange={(e) => { setName(e.target.value); setError(null); }}
            aria-invalid={!!error || undefined} aria-describedby={error ? "shp-name-error" : undefined} />
        </label>
        {error && <p className="form-error" id="shp-name-error" role="alert">{error}</p>}
        <div className="form-actions"><ModalCancel /><button type="submit" className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button></div>
      </form>
    </Modal>
  );
}

/** Whether the owner's computer is out of reach. A short gap shows nothing (lib/boardDown.ts). */
function useOffline(): boolean {
  const state = useSyncExternalStore(boardDown.subscribe, boardDown.state);
  useEffect(() => {
    const off = [onLost(() => boardDown.suspect()), onReconnect(() => boardDown.answered())];
    return () => off.forEach((f) => f());
  }, []);
  return state === "down" || state === "gaveUp";
}

/** Tells the board they are here: every minute, only while the page is on screen, and at once when it comes back. */
function useHere(api: ShareClient, off: boolean) {
  useEffect(() => {
    if (off) return;
    let last = 0;
    const here = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < 5_000) return;
      last = Date.now();
      api.here().catch(none);
    };
    here();
    const t = setInterval(here, HERE_MS);
    document.addEventListener("visibilitychange", here);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", here); };
  }, [api, off]);
}

/** New words on the ticket while the page is out of sight: the AI's finished replies and other people's messages. */
function useUnread(slug: string, id: string, me: string): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const seen = new Set<string>();
    const clear = () => { if (document.visibilityState === "visible") { seen.clear(); setN(0); } };
    const off = subscribe((e) => {
      if (document.visibilityState === "visible") return;
      if (e.type === "draft" && e.profile === slug && e.id === id && !e.text && e.final) return setN((x) => x + 1);
      if (e.type !== "share.message" || e.message.from === me || seen.has(e.message.id)) return;
      // An older message that changed (sent on, reminded) isn't new.
      if (Date.now() - Date.parse(e.message.at) > 60_000) return;
      seen.add(e.message.id);
      setN((x) => x + 1);
    });
    document.addEventListener("visibilitychange", clear);
    return () => { off(); document.removeEventListener("visibilitychange", clear); };
  }, [slug, id, me]);
  return n;
}
