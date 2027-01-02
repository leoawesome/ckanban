import { useDiscardAsk } from "../hooks/useDiscardAsk";
import { BotEditor } from "../features/team/BotProfile";
import { BotNavigation, type Draft as BotDraft } from "../features/team/botHome";
import { BotNames, botNames } from "../hooks/botNames";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { afterBackSteps, backLayersOpen, keptLayers, layersLive, layersOf, leaveOldLayers, pageAgainState, useBackEntry } from "./backEntry";
import { GUARD_MS, GUARD_NOTE, startExitGuard } from "./exitGuard";
import { keepPlacesForLoad, takePlacesAfterLoad } from "../features/chat/chatPlace";
import { keepPlace, shareQuiet, takePlace, useNewVersion } from "./newVersion";
import { anyLayerOpen, useAlertShuts } from "../lib/layers";
import { orderBoards } from "../lib/boardOrder";
import { useViewportFit } from "../lib/sheet";
import { markOpened } from "../features/board/cardState";
import { setLearnedVersions } from "../lib/models";
import { api, changesUnderway, onReconnect, subscribe, waitsForSlot, type Health, type InboxItem, type McpState, type Profile, type QuickChat, type Status, type Ticket } from "../lib/api";
import { BugReportDialog } from "../features/settings/BugReportDialog";
import { OPEN_AUTOMATIONS_EVENT, openAutomations } from "../features/schedules/AutomationCard";
import { automationInHash } from "../features/schedules/automations";
import { ConnectionsDialog } from "../features/connections/ConnectionsDialog";
import { HeaderMenu, type MenuItem } from "./HeaderMenu";
import { ThemePicker } from "./ThemePicker";
import { allTags, hasTags, parseSearch, typedTags, type TagCount } from "../features/board/tagText";
import { KnownTags } from "../features/board/knownTags";
import { BoardSearch } from "../features/board/BoardSearch";

import { ActivityIcon, BoardIcon, MemoryIcon, MoonIcon, MoreIcon, AtIcon, BellIcon, BoltIcon, BugIcon, ChatIcon, ClockIcon, CloseIcon, DeviceIcon, DevicesIcon, GlobeIcon, FolderIcon, InboxIcon, SlidersIcon, KeyboardIcon, LinkIcon, LoopIcon, Logo, PlugIcon, PlusIcon, SearchIcon, SendIcon, TeamIcon, TerminalIcon, WindowIcon } from "../components/icons";
import { TOUCH_QUERY, type InboxHelper } from "../features/helper/Inbox";
import { PhoneDetail, PhonePage } from "./PhonePage";
import { InboxHeader } from "../features/helper/InboxHeader";
import { InboxPage } from "../features/helper/InboxPage";
import { useInboxRows } from "../features/helper/inboxRows";
import { useAlertsView } from "../features/chat/Alerts";
import { onlySnoozed, type SnoozeLength } from "../lib/snooze";
import { NotificationsDialog } from "../features/helper/NotificationsDialog";
import { RecapDialog } from "../features/recap/RecapDialog";
import { CHECK, opensTasks } from "../features/board/attentionGoal";
import { needsAction } from "../features/recap/recap";
import { useRecap } from "../features/recap/useRecap";
import { DevicesDialog } from "../features/browsers/DevicesDialog";
import { BrowsersDialog } from "../features/browsers/BrowsersDialog";
import { OPEN_BROWSERS_EVENT } from "../features/browsers/BrowserChoice";

import { startPushClient } from "../features/helper/push";
import { PushPrompt } from "../features/helper/PushPrompt";
import { PhoneAccessDialog } from "../features/settings/PhoneAccessDialog";
import { chatSays, inboxSays, lessonsText, menuTabSays, PhoneMenu, PHONE_TAB_NAMES, PhoneNav, type PhoneTab } from "./PhoneNav";
import { PanelButtons } from "./PanelButtons";
import { Rail } from "../features/rail/Rail";
import { useAppBadge } from "../features/helper/appBadge";
import { useBoardSounds } from "../features/helper/useBoardSounds";
import { useShipEvents } from "../features/ship/useShipEvents";
import { ShipMoment } from "../features/ship/ShipMoment";
import { markLeaving } from "../features/ship/shipFx";
import { QuickChatPane } from "../features/quickchat/QuickChat";
import { quoteIntoTicket, SideChatContext } from "../features/chat/sideChat";
import { FloatingChats } from "../features/quickchat/FloatingChats";
import { Modal } from "../components/Modal";
import { ChatFace, FloatChooser } from "../features/quickchat/AiPick";
import { useFloatingAis, useReplyDots } from "../features/quickchat/useFloatingAis";
import { aiName, askFace, cantLine, chatBots } from "../features/quickchat/floatingAis";
import { copyHistoricFaces, loadAvatars, useSavedAvatars } from "../features/avatar/AvatarFace";
import { usePhone } from "../hooks/usePhone";
import type { UseTarget } from "../features/usage/PlanSessions";
import { StatusPill, UsageBox, type UsageRequest } from "../features/usage/UsagePill";
import { useUsageAlert } from "../features/usage/PlanUsage";
import { LowDiskBanner } from "../features/disk/LowDiskBanner";
import { DiskAccessNotice } from "../features/diskaccess/DiskAccessNotice";
import { UpdateBanner } from "../features/update/UpdateBanner";
import { BoardDownStrip, useBoardDown } from "../features/offline/BoardDownStrip";
import { RestartNote } from "../features/update/RestartNote";
import { restartPill } from "../features/update/updateText";
import type { RestartState, VersionInfo } from "../lib/api/types/disk";
import { ClaudeSignInStrip } from "../features/claudeSignin/ClaudeSignInStrip";
import { useUsage } from "../hooks/useUsage";
import { Board, useCollapsedColumns } from "../features/board/Board";
import { doneNotDrawn, familyHere, familyMissing, joinsBoard } from "../features/board/donePaging";
import { pruneCardMemory } from "../features/board/Card";
import { boardColumnOf, columnNeighbours, columnOrder, nextInColumn, STATUS_MENU, type Place } from "../features/board/columns";
import { isOwnAction } from "../features/helper/sounds";
import { ColumnPicker } from "../components/ColumnPicker";
import { setThemeChoice, type ThemeChoice } from "./theme";
import { afterBar, ticketActions } from "../features/board/ticketActions";
import { onBoard } from "../features/family/family";
import { FOUND_PAGE, searchBoard, textMatch, unseenFound } from "../features/ticket/toolTickets";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { DeleteTicketDialog } from "../features/ticket/DeleteTicketDialog";
import { parkNeedsConfirm, parkText, parkTitle } from "../features/family/familyActions";
import { NewTicketDialog } from "../features/board/NewTicketDialog";
import { AlreadyMade } from "../features/board/unsentTicket";
import { useUnsentTicket } from "../features/board/useUnsentTicket";
import { SharePicker } from "../features/board/SharePicker";
import { useSettled, useShareIn } from "../features/board/useShareIn";
import { keptDraft } from "../features/board/shareIn";
import { ProfileDialog } from "../features/settings/ProfileDialog";
import { BoardSettingsDialog } from "../features/settings/BoardSettingsDialog";
import { SchedulesPage } from "../features/schedules/SchedulesPage";
import { SnippetsDialog } from "../features/board/SnippetsDialog";
import { Activity } from "../features/activity/Activity";
import { HistoryList, type Filter } from "../features/activity/history";
import { OPEN_SNIPPETS_EVENT } from "../features/board/snippets";
import { FindLinksDialog } from "../features/ticket/FindLinksDialog";
import { BoardPicker } from "./BoardPicker";
import { boardSaves } from "./boardSaves";
import { BoardSwitcher, ShortcutsDialog } from "./Shortcuts";
import { ChatLine, CommandBar, type CommandAction } from "./CommandBar";
import { requestChatJump } from "../features/chatsearch/chatJump";
import { HintLegend, useHintReveal } from "../components/KeyHint";
import { huddlesLive } from "../features/huddle/huddleText";
import { TicketDrawer } from "../features/ticket/TicketDrawer";
import { pageCover, panelPlace, type PanelId } from "./panelState";
import { usePanels, useWindowWidth } from "../hooks/usePanels";

import { toast, Toaster } from "../components/toast";
import { ShareBanner } from "../features/share/ShareBanner";
import { ShareBar } from "../features/share/ShareBar";
import { ShareWindows } from "../features/share/ShareWindows";
import { useSharesSync } from "../features/share/store";
import { tapFailed } from "../components/tapFailed";
import { clearArrival, noteServerMove } from "../features/board/arrivals";
import { AddTeammate } from "../features/joining/AddTeammate";
import { SetupNavigation, type SetupVisit } from "../features/joining/setupVisit";
import { FirstTeammate } from "../features/joining/FirstTeammate";
import { reloadProviders, ticketProvider, useProviders } from "../hooks/useProviders";
import { setAiTools } from "../hooks/useAiTools";
import { useTeammates } from "../hooks/useTeammates";
import { SetupChecklist } from "../features/board/SetupChecklist";
import { SuggestedWork } from "../features/dreaming/SuggestedWork";
import { useSuggestions } from "../features/dreaming/useSuggestions";
import { boardIsNew } from "../features/board/setupSteps";

import type { HuddleSeed, TeamRequest } from "../features/team/Team";
import { PageTakesBack } from "../components/Modal";
import { liveHuddleCount, useBoardHuddles, useHuddleIdleTick } from "../features/huddle/huddle";
import { runCounts } from "../features/board/boardStats";
import { ParallelConfirm } from "../features/ticket/ParallelConfirm";
import { AvatarEditorHost } from "../features/avatar/AvatarEditor";
import { closeSteps, openDepth } from "../features/board/ticketHistory";
import { hashMoved, helperApi, messagePageOf, messagesRoute, noticeDue, setHelperStatus, takeReadFromHash, useHelper } from "../features/helper/helper";
import { backFromMessage, marker, settleMessagesEntry } from "../features/chat/msgNav";
import { HelperNotice, MessagePage } from "../features/chat/Messages";
import { ASK_AI_KEY, LAST_PROFILE, setupSkipped, skipSetup, NO_VIA, sameMap, FILTERS, type FilterId, readDismissed, saveDismissed, quiet, readLast, checkinOffer } from "./appState";
import { isOwnBoard } from "../lib/ownBoard";
import { activityHash, activityRoute, chatHash, chatRoute, focusedCardId, parseHash, hashFor, refocusCard } from "./hash";
import { useInboxActions } from "./useInboxActions";
import { useCardMoves } from "./useCardMoves";
import { useSnooze } from "./useSnooze";
import { useTracking } from "./useTracking";
import { useAppKeys } from "./useAppKeys";
import { ChatBrowser, InAppHost } from "../features/webview/AppBrowser";
import { PhoneChatHeader, type ChatTools } from "../features/chatpage/ChatTools";
import { goKeys, type GoPage } from "./keynav";
import { closeFramedTicket, enterTicketFrame, FRAME_GO, frameGo, useTicketFrame, type FrameGo } from "./ticketFrame";
import { FramedState } from "./FramedState";
import { useChatPage } from "../features/chatpage/useChatPage";
import { NO_PLACE, type ChatPlace } from "../features/chatpage/place";
import { GoTo } from "./GoTo";
import { useInbox } from "./useInbox";
import { useBoardData } from "./useBoardData";
import { hostKind, machine, setHost } from "../lib/host";
import { TicketLinkContext, ticketFinder, type TicketLinks } from "../lib/ticketLinkContext";

// Opened from a tap on an urgent alert about one ticket: mark that message read before the first parseHash.
takeReadFromHash();

// xterm.js and highlight.js only load once the panel is opened. After an upgrade the old chunk is gone:
// reload once to get the new build instead of blanking the whole page.
// The Team, Memory and Dreaming pages.
const TeamPage = lazy(() => import("../features/team/Team").then((m) => ({ default: m.TeamPage }), () => ({
  default: () => <div className="empty">Couldn't load Team. Reload the page.</div>,
})));
const MemoryPage = lazy(() => import("../features/team/MemoryPage").then((m) => ({ default: m.MemoryPage }), () => ({
  default: () => <div className="empty">Couldn't load Memory. Reload the page.</div>,
})));
const DreamingPage = lazy(() => import("../features/dreaming/DreamingPage").then((m) => ({ default: m.DreamingPage }), () => ({
  default: () => <div className="empty">Couldn't load Dreaming. Reload the page.</div>,
})));
const ChatPage = lazy(() => import("../features/chatpage/ChatPage").then((m) => ({ default: m.ChatPage }), () => ({
  default: () => <div className="empty">Couldn't load Chat. Reload the page.</div>,
})));
const isPage = (tab: PhoneTab): tab is "chat" | "team" | "memory" | "dreaming" => tab === "chat" || tab === "team" || tab === "memory" || tab === "dreaming";
type Routine = "schedules" | "automations";
const NO_TICKETS: Ticket[] = [];
/** What the page puts back after it loaded a new version by itself; the address has the board, the ticket and its tab. */
type KeptPlace = { board: string; tab: PhoneTab; routine: Routine | null; team: TeamRequest; dream?: string | null; chat?: ChatPlace; filters: FilterId[]; tags: string[] };
const isRoutine = (page: PhoneTab | Routine): page is Routine => page === "schedules" || page === "automations";
/** The address in front names the Inbox (#/~messages), not one message. */
const isInboxAddress = () => messagesRoute(location.hash)?.id === null;
/** A first load on the Chat page's address. After a reload its entry still names the page's Back step: leaveOldPage opens it. */
const startsOnActivity = () => !!activityRoute() && !layersOf(history.state).length;
const startsOnChat = () => !!chatRoute() && !layersOf(history.state).length;
/** Where a page was opened from. */
interface PageFrom {
  tab: PhoneTab;
  routine: "schedules" | "automations" | null;
  /** What Team showed, when it was that page. */
  team: TeamRequest;
  /** The address of the ticket or alert the page was opened from, one history entry below. */
  over: string | null;
  /** Where that page itself had been opened from. */
  prev: PageFrom | null;
}

type PanelsModule = Pick<typeof import("../features/chat/SidePanels"), "default" | "PhonePanels">;
const panelsModule = (): Promise<PanelsModule> => import("../features/chat/SidePanels").then((m) => {
  sessionStorage.removeItem("ckanban.chunkReload");
  return m;
}, () => {
  if (!sessionStorage.getItem("ckanban.chunkReload")) {
    sessionStorage.setItem("ckanban.chunkReload", "1");
    location.reload();
  }
  const Failed = () => <aside className="side-panels sp-failed">Couldn't load the panel. Reload the page.</aside>;
  return { default: Failed as unknown as PanelsModule["default"], PhonePanels: Failed as unknown as PanelsModule["PhonePanels"] };
});
const SidePanels = lazy(panelsModule);
const PhonePanels = lazy(() => panelsModule().then((m) => ({ default: m.PhonePanels })));


export function App() {
  /** This page is the ticket beside the chat (ticketFrame.ts): only the ticket, nothing of the board around it. */
  const [framed] = useState(enterTicketFrame);
  const [profiles, setProfiles] = useState<Profile[] | null>(null);
  /** The teammates' own boards (lib/ownBoard.ts), read when a ticket of one opens. Never in a list to pick from. */
  const [ownBoards, setOwnBoards] = useState<Profile[] | null>(null);
  const [startSlug] = useState(() => parseHash().slug);
  const [slug, setSlug] = useState<string | null>(startSlug ?? readLast());
  const [tickets, setTickets] = useState<Ticket[]>([]);
  // The board whose tickets are in `tickets`: until it matches the board shown, the list is still loading (not empty).
  const [loadedSlug, setLoadedSlug] = useState<string | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  // The one panel floating over the board on computers (SidePanels.tsx): Terminal or Files; its width is kept per board.
  const panels = usePanels(slug);
  const [selectedId, setOpenId] = useState<string | null>(parseHash().ticket);
  // A message's page (#/~messages/<id>): shown in place of the board, under the same top bar.
  const [msgAsked, setMsgRoute] = useState(() => messagePageOf(location.hash));
  const phone = usePhone();
  // A page with unsaved edits stays until they are saved or dropped (asked below): an alert's page takes
  // its place, and the edits would go with it. The alert then shows, or Back leaves it.
  const [settingsDirty, setSettingsDirty] = useState(false);
  const msgRoute = settingsDirty ? null : msgAsked;
  // A notification can cover an existing ticket. Its history entry restores the ticket on Back.
  const openId = msgRoute ? null : selectedId;
  // Keep the current reminder note in memory across a trip to its ticket.
  const reminderDraft = useRef({ id: "", text: "" });
  const helper = useHelper();
  // Close went Back over the tickets opened in a row: if it lands on a ticket we didn't open (a pasted link), show the board instead.
  const closing = useRef(false);
  // The open ticket was reached with prev/next: the drawer stays put instead of sliding in again.
  const stepped = useRef(false);
  // Column and ticket order prev/next follow, frozen when the drawer opens (see below).
  const [navOrder, setNavOrder] = useState<{ column: Place; ids: string[] } | null>(null);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [inboxLoaded, setInboxLoaded] = useState(false);
  const [query, setQuery] = useState("");
  // Tags picked on a card (computers) or in the # list, shown as chips in the search box (typed #tags stay in the query).
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  useEffect(() => setTagFilter([]), [slug]);
  const clearSearch = () => { setQuery(""); setTagFilter([]); };
  const phoneSearchButton = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Phones: the top bar 🔍 on the Board tab opens and closes the search and filter panel under the top bar (Done closes it
  // too and keeps the search and filters).
  const [phoneSearch, setPhoneSearch] = useState(false);
  const inboxTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [profileDialog, setProfileDialog] = useState<"new" | null>(null);
  const [newTicket, setNewTicket] = useState(false);
  const [botDraft, setBotDraft] = useState<BotDraft>();
  const [routineBot, setRoutineBot] = useState<string>();
  useEffect(() => { if (!newTicket) setBotDraft(undefined); }, [newTicket]);
  // Setup's first teammate: open by itself on a board that has nobody yet, once per page and board; the Get started card
  // and New ticket open it again. It stays open over its own first ticket, so it is kept apart from `needsFirst`.
  const { mates, reload: reloadMates } = useTeammates(slug);
  const [setup, setSetup] = useState<{ slug: string; step: boolean } | null>(null);
  const setupShown = useRef(new Set<string>());
  useEffect(() => {
    if (framed || !slug || !mates?.needsFirst || setupShown.current.has(slug) || setupSkipped(slug)) return;
    setupShown.current.add(slug);
    setSetup({ slug, step: true });
  }, [slug, mates?.needsFirst]);
  const [addMate, setAddMate] = useState(false);
  const openSetup = () => slug && setSetup({ slug, step: false });
  /** For loading in the background: the strip says it while the board is away. */
  const loadFailed = (e: Error) => toast(e.message, { tone: "error", quiet: true });
  // The board (daemon) not answering: a strip under the header over the faded board, in place of the update banner.
  const downState = useBoardDown();
  const boardDown = downState === "down" || downState === "gaveUp";
  const [filters, setFilters] = useState<Set<FilterId>>(new Set());
  const { collapsed, setColumnCollapsed, temporary, setTemporary } = useCollapsedColumns();
  const folded = (id: Status) => collapsed.has(id) && id !== temporary;
  // A focused card's M (Move to column) and ⌘K Delete ticket…; cmdCard: the card focused when ⌘K opened.
  const [moveAsk, setMoveAsk] = useState<string | null>(null);
  const [deleteAsk, setDeleteAsk] = useState<string | null>(null);
  const [cmdCard, setCmdCard] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  // Model names all over the page come from the AIs' own lists: draw again when they arrive or change.
  const providers = useProviders();
  const [shortcuts, setShortcuts] = useState(false);
  useHintReveal(); // its legend, <HintLegend />, sits at the top of the JSX below
  const [bugReport, setBugReport] = useState(false);
  // ⌘K command bar and usage popover.
  /** ⌘K is open; a text: with these words typed. */
  const [commandBar, setCommandBar] = useState<boolean | string>(false);
  const [usageRequest, setUsageRequest] = useState<UsageRequest | null>(null);
  // Plan usage and the plan's totals: the header pill, and the Menu on phones.
  const usage = useUsage();
  const usageAlert = useUsageAlert(usage);
  const [boardSwitcher, setBoardSwitcher] = useState(false);
  // Command to type into the Terminal panel (e.g. "claude mcp login x"); n makes repeats count.
  const [panelCommand, setPanelCommand] = useState<{ board: string; text: string; n: number } | null>(null);
  // The panel to put the keyboard in; n makes repeats count.
  const [panelFocus, setPanelFocus] = useState<{ id: PanelId; n: number } | null>(null);
  // Phones show the panel full screen instead (PhonePanels), or null.
  const [phonePanel, setPhonePanel] = useState<PanelId | null>(null);
  /**
   * Shows a panel over the board (in place of the one showing) and puts the keyboard in it; on a phone, shows it full
   * screen.
   */
  const openPanel = (id: PanelId) => {
    if (barless) return;
    if (phoneRef.current) setPhonePanel(id);
    else {
      panels.open(id);
      setPanelFocus({ id, n: Date.now() });
    }
  };
  /** A top bar panel icon: shows its panel, or closes it when it is the one showing. */
  const togglePanelIcon = (id: PanelId) => {
    if (panels.state.open === id) return panels.close();
    openPanel(id);
  };
  // Who floats as a chat (app wide), the chat window open on a computer, who the phone chat talks to.
  const floating = useFloatingAis(slug);
  useEffect(() => { if (mates) void copyHistoricFaces(mates); }, [mates]);
  const availableChats = useMemo(() => chatBots(floating.ais, mates?.teammates), [floating.ais, mates]);
  const floatingAis = { ...floating, ais: availableChats };
  const [aiOpen, setAiOpen] = useState<string | null>(null);
  const [chooseChat, setChooseChat] = useState(false);
  const [aiChooser, setAiChooser] = useState(false);
  useEffect(() => {
    if (aiOpen || aiChooser || chooseChat) floatingAis.refresh();
  }, [aiOpen, aiChooser, chooseChat]);
  // The window of a teammate this board doesn't have (another board opened, or it was deleted or renamed) closes.
  useEffect(() => {
    if (aiOpen?.startsWith("teammate:") && floatingAis.ais && !floatingAis.ais.some((a) => a.id === aiOpen)) setAiOpen(null);
  }, [floatingAis.ais]);
  // ⋯ "Chat with…": opens the window with its teammate switch open.
  const [aiSwitchRequest, setAiSwitchRequest] = useState(0);
  const [askPick, setAskPick] = useState(() => {
    try { return localStorage.getItem(ASK_AI_KEY) ?? ""; } catch { return ""; }
  });
  const names = useMemo(() => botNames(mates, providers?.flatMap((p) => p.removed ? [p.id] : [])), [mates, providers]);
  const revision = mates?.coreRevision ?? 0;
  const starter = mates?.teammates.find((m) => m.isDefault);
  const askAi = !availableChats ? "" : askFace(availableChats, askPick, revision, starter ? `teammate:${starter.name}` : "");
  // Like the desktop window, an open phone chat stays put when settings change elsewhere.
  const [phoneChat, setPhoneChat] = useState<{ slug: typeof slug; id: string } | null>(null);
  const pickAskAi = (id: string) => {
    const pick = `${revision}|${id}`;
    setAskPick(pick);
    try { localStorage.setItem(ASK_AI_KEY, pick); } catch {}
    if (phoneRef.current) setPhoneChat({ slug, id });
  };
  const openAiChat = (aiId?: string, pick?: boolean) => {
    const id = aiId ?? askAi;
    if (!id || (pick && phoneRef.current)) {
      setChooseChat(true);
      return;
    }
    if (aiId) pickAskAi(aiId);
    if (phoneRef.current) {
      const pickChat = () => setPhoneChat({ slug, id });
      // Schedules stays mounted underneath. Other pages use the usual return path.
      if (routine && !msgRoute && !openId) leavePage.current(() => { pickChat(); setPhoneTab("ask"); });
      else openPage("ask", pickChat);
      return;
    }
    setAiOpen(id);
    if (pick) setAiSwitchRequest(Date.now());
  };
  const [mcp, setMcp] = useState<McpState | null>(null);
  const setupVisit = useRef<SetupVisit | null>(null);
  const leaveSetup = useCallback(() => {
    const visit = setupVisit.current;
    if (!visit) return true;
    const question = visit.busy
      ? "Saving is still in progress. Switch boards and discard this draft? The request may still succeed."
      : visit.dirty.current ? "Discard unsaved setup changes and switch boards?" : null;
    if (question && !window.confirm(question)) return false;
    setupVisit.current = null;
    setSetup(null);
    setAddMate(false);
    return true;
  }, []);

  const pageDirty = useRef(false);
  pageDirty.current = settingsDirty;
  const discard = useDiscardAsk(settingsDirty);
  const msgWaits = msgAsked && !msgRoute ? msgAsked.id : null;
  useEffect(() => { if (msgWaits) leavePage.current(() => setSettingsDirty(false)); }, [msgWaits]);
  // The open ticket's description has unsaved edits: G then a letter asks before leaving it.
  const [ticketDirty, setTicketDirty] = useState(false);
  const ticketDiscard = useDiscardAsk(ticketDirty);
  const dropTicketEdit = useRef<() => void>(undefined);
  /** It is the text of a file open in the ticket: a link to another ticket asks too. */
  const fileDirty = useRef(false);
  const leaveTicket = useRef(ticketDiscard.leave);
  leaveTicket.current = ticketDiscard.leave;
  const onTicketDirty = useCallback((dirty: boolean, drop?: () => void, file = false) => { setTicketDirty(dirty); dropTicketEdit.current = drop; fileDirty.current = dirty && file; }, []);
  const leavePage = useRef(discard.leave);
  leavePage.current = discard.leave;
  useEffect(() => {
    if (!settingsDirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [settingsDirty]);
  const [routine, changeRoutine] = useState<"schedules" | "automations" | null>(null);
  /** Opens the page (null: leaves it), and `link` picks an item on it: once the page is there, so on a phone Back closes
   *  the item first. */
  const setRoutine = useCallback((page: typeof routine, link?: () => void) => {
    if (page && framed) frameGo({ page });
    else if (page) openRoutine.current(page, link);
    else changeRoutine(null);
  }, []);
  const openRoutine = useRef((_page: Routine, _link?: () => void) => {});
  const [routineItem, setRoutineItem] = useState<(() => void) | null>(null);
  const schedulesOpen = routine === "schedules";
  const automationsOpen = routine === "automations";
  const routineBackLabel = schedulesOpen ? "Back to Schedules" : automationsOpen ? "Back to Automations" : undefined;
  useEffect(() => { if (!schedulesOpen) setRoutineBot(undefined); }, [schedulesOpen]);
  // One-time scheduled jobs (Schedules → Upcoming, the chip on the ticket that scheduled them); jobFilter: one ticket's only.
  const [jobFilter, setJobFilter] = useState<string | null>(null);
  const openSchedules = useCallback((ticketId: string | null = null) => {
    if (framed) return frameGo({ page: "schedules", ticket: ticketId });
    setRoutine("schedules", () => setJobFilter(ticketId));
  }, []);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [activity, setActivity] = useState(() => new HistoryList(activityRoute() ?? "all"));
  const [activityAsked, askActivity] = useState<{ kind: Filter } | null>(null);
  const activityNext = useRef<Filter | null>(null);
  useEffect(() => {
    const on = () => setSnippetsOpen(true);
    window.addEventListener(OPEN_SNIPPETS_EVENT, on);
    return () => window.removeEventListener(OPEN_SNIPPETS_EVENT, on);
  }, []);
  const [findLinksOpen, setFindLinksOpen] = useState(false);
  // Automations (this board) and the board's passes in Connections: they fetch for themselves and refetch when this
  // counter moves (the server says an automation or a pass changed).
  useEffect(() => { if (!automationsOpen) setAutomationPick(null); }, [automationsOpen]);
  /** The automation Automations opens on (a saved chat card's "Open in Automations"). */
  const [automationPick, setAutomationPick] = useState<string | null>(null);
  useEffect(() => {
    const on = (e: Event) => {
      const id = (e as CustomEvent<{ loopId?: string }>).detail?.loopId ?? null;
      if (framed) return frameGo({ page: "automations", loop: id });
      setRoutine("automations", () => setAutomationPick(id));
    };
    window.addEventListener(OPEN_AUTOMATIONS_EVENT, on);
    return () => window.removeEventListener(OPEN_AUTOMATIONS_EVENT, on);
  }, []);
  /** The Schedules page shows every board's items ("All boards" in the top bar); `slug` stays the app's board. */
  const [allBoards, setAllBoards] = useState(false);
  // A link opens its item on the item's own board, and leaving the page brings the app's board back.
  const routineLink = jobFilter ?? routineBot ?? automationPick;
  useEffect(() => { if (routineLink || !routine) setAllBoards(false); }, [routineLink, routine]);
  const unlinkRoutine = useCallback(() => { setJobFilter(null); setRoutineBot(undefined); setAutomationPick(null); }, []);
  const [autoTick, setAutoTick] = useState(0);
  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  // The page showing, on both layouts ("ask", the full-screen chat, only on phones).
  const [phoneTab, setPhoneTab] = useState<PhoneTab>(() => (isInboxAddress() ? "inbox" : startsOnActivity() ? "activity" : startsOnChat() ? "chat" : "board"));
  const [chatPlace, setChatPlace] = useState<ChatPlace>(() => chatRoute() ?? NO_PLACE);
  // Started on the Inbox's or the Chat page's own address (a bookmark, an old link): the board goes under it, before the
  // page's Back step below.
  useEffect(() => { if (isInboxAddress() || startsOnActivity() || startsOnChat()) history.replaceState(null, "", hashFor(slug)); }, []);
  // The phone chat's message box stays above the phone keyboard (the page takes the height the keyboard leaves).
  const appRef = useRef<HTMLDivElement>(null);
  const connections = phoneTab === "connections";
  /** The Chat page: its switch, chats and count. */
  const chatPage = useChatPage();
  /**
   * The Chat page on a computer has no top bar: it is about all boards, the bar mostly about one. Its Inbox, plan use and
   * ⋯ are the page's own (chatTools below). The board's picker, Terminal and Files aren't there, nor do their keys work.
   */
  const barless = phoneTab === "chat" && !phone && !framed && !routine && !msgRoute && (!profiles || isOwnBoard(slug) || (profiles.length ? profiles.some((p) => p.slug === slug) : chatPage.state?.on !== false));
  useViewportFit(appRef, phone && (phoneTab === "ask" || phoneTab === "chat"));
  // Phone Back (the gesture, browser Back, Ask's ‹) from any tab but Board goes to the Board tab, so the board is always
  // the last screen before leaving the app (exitGuard.ts takes over there). One entry for every other tab: switching
  // between them keeps it, the tab bar's Board goes back over it. `keep`: a ticket opened from the tab carries it.
  // Computers have the same one. A page opened by openPage below goes back to where it was opened from.
  const paged = phoneTab !== "board" || !!routine;
  const pagedRef = useRef(paged);
  pagedRef.current = paged;
  /** The board in the address under the open page, when another one was picked on it ("*": any, after a reload). */
  const boardUnder = useRef<string | null>(null);
  useBackEntry(paged, () => leavePage.current(() => {
    // The phone's chat covers the Schedules page: back to that.
    if (routine && phoneTab === "ask") return setPhoneTab("board");
    const from = cameFrom.current;
    // Another address replaced the page's own (a link to an alert): that is no Back, so only leave the page.
    // A direct Chat link starts above #/ before the board name is known. That same
    // entry stays underneath later pages, including Inbox after a tab change.
    const initialBoard = location.hash === hashFor(null) && (phone || from?.tab === "activity" || (phoneTab === "team" && from?.tab === "chat"));
    if (!from || (!initialBoard && location.hash !== hashFor(slugRef.current))) {
      cameFrom.current = null;
      changeRoutine(null);
      return setPhoneTab("board");
    }
    returnTo.current(from);
    // The ticket or alert it was opened from is one entry further down.
    if (from.over) afterBackSteps(() => history.back());
  }), {
    keep: true, watchUntouched: true,
    // A new chat hash has no layer tokens. Keep the page alive until openPage can record it.
    ignorePop: () => !!chatRoute() && !layersOf(history.state).length,
  });
  // Keep the conversation under a ticket. A page covering Chat restores it from chatPlace.
  useBackEntry(phone && phoneTab === "chat" && !routine && !!chatPlace.bot,
    () => setChatPlace(NO_PLACE), { keep: true, watchUntouched: true });
  // After the page's own Back step above, so the item's comes on top of it.
  useEffect(() => { if (routineItem) { setRoutineItem(null); routineItem(); } }, [routineItem]);
  // A reload keeps the address but not the page: step back over what the page had added, or Back does nothing later.
  // The Inbox opens again: its entry says it was that page (ckInbox).
  /** The Chat page, asked for by an address: opened once the entry under that address is in front. */
  const chatNext = useRef<ChatPlace | null>(null);
  const [chatAsked, askChat] = useState<{ place: ChatPlace } | null>(null);
  const leaveOldPage = useCallback(() => {
    if (parseHash().ticket || messagesRoute(location.hash)) return false;
    const inbox = !!history.state?.ckInbox;
    const chat = chatRoute();
    const kind = activityRoute();
    if (!leaveOldLayers()) return false;
    // Opened again by onHash, once the address of the entry under it is there.
    if (chat) chatNext.current = chat;
    if (kind) activityNext.current = kind;
    if (inbox) afterBackSteps(() => { if (!parseHash().ticket && !messagesRoute(location.hash)) setPhoneTab("inbox"); });
    return true;
  }, []);
  useEffect(() => { if (leaveOldPage()) boardUnder.current = "*"; }, []);
  const onInbox = useRef(false);
  onInbox.current = phoneTab === "inbox" && !routine;
  useEffect(() => {
    if (paged) afterBackSteps(() => {
      const { ckInbox, ...state } = history.state ?? {};
      if (!!ckInbox === onInbox.current || !layersOf(state).length || parseHash().ticket || messagesRoute(location.hash)) return;
      history.replaceState(onInbox.current ? { ...state, ckInbox: true } : state, "");
    });
  }, [paged, phoneTab, routine]);
  /** The day Dreaming shows; null: the newest. Kept while another page is open, so Back shows it again. */
  const [dreamDay, setDreamDay] = useState<string | null>(null);
  /** The Chat page is in front, or a ticket opened over it. */
  const onChat = phoneTab === "chat" && !routine && !msgRoute;
  const chatShown = onChat && !openId;
  const onActivity = phoneTab === "activity" && !routine && !msgRoute;
  const feed = onActivity && !openId ? activity.kind : null;
  const chatNow = useRef({ shown: chatShown, feed, place: chatPlace, main: "" });
  chatNow.current = { shown: chatShown, feed, place: chatPlace, main: chatPage.state?.chats[0]?.bot ?? "" };
  // Its address, on the page's own entry: a reload, Back and Forward find the teammate and the ticket. ckUnder: the app's
  // board, which the address doesn't name (a ticket of another board may have been open over the page).
  const writePageAddress = useCallback(() => afterBackSteps(() => {
    const { shown, feed, place, main } = chatNow.current;
    const at = chatRoute();
    // A direct phone link can leave #/ under the chat before the profiles arrive.
    if (!shown && !at && !feed && !activityRoute() && !(location.hash === hashFor(null) && slugRef.current)) return;
    if (!layersLive(history.state) || parseHash().ticket || messagesRoute(location.hash)) return;
    const { ckUnder, ...state } = history.state;
    const next = feed ? activityHash(feed) : shown ? chatHash(place, main) : hashFor(slugRef.current);
    if (location.hash !== next) history.replaceState(shown || feed ? { ...state, ckUnder: ckUnder ?? slugRef.current } : state, "", next);
  }), []);
  useEffect(writePageAddress, [feed, chatShown, chatPlace, chatPage.state?.chats[0]?.bot]);
  const [teamRequest, setTeamRequest] = useState<(TeamRequest & { n: number }) | null>(null);
  const cameFrom = useRef<PageFrom | null>(null);
  /** What Team shows now (it reports it). */
  const teamPlace = useRef<TeamRequest>({ action: "show", view: "teammates" });
  const onTeamPlace = useCallback((p: TeamRequest) => { teamPlace.current = p; }, []);
  const returnTo = useRef((from: PageFrom) => {
    cameFrom.current = from.prev;
    if (from.tab === "team") setTeamRequest({ ...from.team, n: Date.now() });
    changeRoutine(from.routine);
    setPhoneTab(from.tab);
  });
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!phone) {
      setMenuOpen(false);
      setPhoneSearch(false);
      setPhoneTab(tab => tab === "ask" ? "board" : tab);
    }
  }, [phone]);
  const [phoneAccess, setPhoneAccess] = useState<boolean | "cloudflare">(false);
  useSharesSync();
  // "push": opened from the Get started checklist, on the Phone push setting.
  const [notifications, setNotifications] = useState<boolean | "push">(false);
  const { recap, closeRecap, refreshRecap } = useRecap(!!openId || !!msgRoute, slug && openId ? { board: slug, id: openId } : null, !framed);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [browsersOpen, setBrowsersOpen] = useState(false);
  /** The user's own browser: beside the chat on the Chat page, over the whole screen on a phone. */
  const [webOpen, setWebOpen] = useState(false);
  // It goes with the Chat page.
  useEffect(() => { if (!phone && !barless) setWebOpen(false); }, [phone, barless]);
  // A tap on a "browser logged out" alert (#/<board>?browsers): open the Browsers window on that board.
  useEffect(() => {
    const take = () => {
      if (!/^#\/[^?]*\?(.*&)?browsers(&|=|$)/.test(location.hash)) return;
      history.replaceState(history.state, "", location.hash.replace(/\?.*$/, ""));
      setBrowsersOpen(true);
    };
    take();
    window.addEventListener("hashchange", take);
    return () => window.removeEventListener("hashchange", take);
  }, []);
  // The same for an alert about an automation (#/<board>?automation=<id>).
  useEffect(() => {
    const take = () => {
      const id = automationInHash(location.hash);
      if (!id) return;
      history.replaceState(history.state, "", location.hash.replace(/\?.*$/, ""));
      openAutomations(id);
    };
    take();
    window.addEventListener("hashchange", take);
    return () => window.removeEventListener("hashchange", take);
  }, []);
  // "Need another browser? … Browsers" in a ticket's or schedule's browser pick.
  useEffect(() => {
    const show = () => setBrowsersOpen(true);
    window.addEventListener(OPEN_BROWSERS_EVENT, show);
    return () => window.removeEventListener(OPEN_BROWSERS_EVENT, show);
  }, []);
  // Phone notifications: tell the daemon while the board is on screen here, open tapped notifications' tickets.
  useEffect(() => (framed ? undefined : startPushClient()), []);
  const [version, setVersion] = useState<VersionInfo | null>(null);
  const versionRef = useRef(version);
  versionRef.current = version;

  // The board the address asked for (typed, a link, Back), not one the page wrote there itself.
  const named = useRef(startSlug);
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;
  const showProfiles = useCallback((ps: Profile[]) => { profilesRef.current = ps; setProfiles(ps); }, []);
  const reads = useRef({ last: 0, shown: 0 });
  const reload = useRef(() => {});
  const [saves] = useState(() => boardSaves<Profile>({
    read: () => profilesRef.current ?? [], show: showProfiles, save: api.moveBoard, reload: () => reload.current(),
    failed: (e, { slug, lessUsed }, boards) => tapFailed(e, "move", boards.find((p) => p.slug === slug)?.name ?? slug,
      lessUsed === undefined ? "" : lessUsed ? " to Less used" : " up to the main boards"),
  }));
  const loadProfiles = useCallback(async () => {
    const read = ++reads.current.last;
    const withMoves = saves.reading();
    // Main boards first, then Less used: every board list and key reads this one order.
    const withOwn = isOwnBoard(slugRef.current);
    const all = await api.profiles(withOwn);
    const ps = withMoves(orderBoards(all.filter((p) => !p.ofTeammate)));
    // A slower answer to an earlier read is older than what shows.
    if (read < reads.current.shown) return;
    reads.current.shown = read;
    showProfiles(ps);
    if (withOwn) setOwnBoards(all.filter((p) => p.ofTeammate));
    const there = (s: string) => ps.some((p) => p.slug === s) || (isOwnBoard(s) && (!withOwn || all.some((p) => p.slug === s)));
    // Gone, but the address names it: that is said on the page. A board only remembered from last time isn't.
    setSlug((cur) => (cur && (there(cur) || (ps.length && cur === named.current)) ? cur : ps[0]?.slug ?? null));
  }, []);
  reload.current = () => void loadProfiles().catch(() => {});

  const slugRef = useRef(slug);
  slugRef.current = slug;
  const {
    doneLoading, donePaged, doneUnseen, doneUnseenRef, extraIds, jobs, schedules, jobTick, scheduleTick, loadJobs, loadMoreDone, loadSchedules, loadTickets,
    recountSoon, refreshSchedulesSoon, setDoneUnseen, setTagsUnseen, tagsUnseen, takeExtra, ticketsRef, whole,
  } = useBoardData({
    setLoadedSlug, setTickets, slugRef, tickets,
  });

  const {
    inboxState, retryInbox, inboxHas, inboxLists, inboxMayChange, loadInbox, refreshInboxSoon, setSnoozed, snoozed,
  } = useInbox({
    inboxTimer, setInbox, setInboxLoaded,
  });

  useEffect(() => {
    loadProfiles().catch(loadFailed);
    loadInbox();
    quiet(api.health, "tool checks", setHealth);
    // The computer's kind first, so the page's "Mac" or "computer" is right when it re-renders.
    quiet(api.version, "the version", (v: VersionInfo) => { setHost(v.host); setVersion(v); });
    quiet(api.mcp, "connections", setMcp);
    // Which version each model alias means (learned from runs), for labels like "Fable (5.2)".
    api.claudeDefaults().then((d) => setLearnedVersions(d.versions, d.versionsSince)).catch(() => {});
  }, [loadProfiles, loadInbox]);
  /** The Inbox, asked for by its address: opened once that address is gone (below, where openPage is). */
  const inboxNext = useRef(false);
  const [inboxAsked, askInbox] = useState(0);
  // Browser Back/Forward and pasted links drive the open board and ticket.
  useEffect(() => {
    // sw.js adds ?from=notif when a tapped notification started the app.
    if (new URLSearchParams(location.search).get("from") === "notif") history.replaceState(history.state, "", location.pathname + location.hash);
    // A message's page opened by a fresh load: the Inbox goes under it, so Back lands there.
    settleMessagesEntry(history, location.hash, true);
    setMsgRoute(messagePageOf(location.hash));
    // Remember only the last push. On Cancel, replacing its URL alone would leave an
    // extra Back step above the sheet. Never step back again for a traversal or replace.
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    let pushedFrom: string | undefined;
    const trackPush = (event: Event) => {
      const entry = event as Event & { navigationType: string; from: { url?: string } };
      pushedFrom = setupVisit.current && entry.navigationType === "push" ? entry.from.url : undefined;
    };
    const onHash = (e: HashChangeEvent) => {
      let next = parseHash().slug;
      // Back from a page on which another board was picked: the address under it still names the old one.
      const under = boardUnder.current;
      if (!layersOf(history.state).length) boardUnder.current = null;
      if (under && next && next !== slugRef.current && (under === next || under === "*") && !parseHash().ticket) {
        history.replaceState(history.state, "", hashFor(slugRef.current));
        next = slugRef.current;
      }
      if (next && next !== slugRef.current && ((pageDirty.current &&
          !window.confirm("Discard unsaved changes and switch boards?")) || !leaveSetup())) {
        const undoPush = setupVisit.current && pushedFrom && pushedFrom === e.oldURL;
        history.replaceState(history.state, "", (e.oldURL && new URL(e.oldURL).hash) || hashFor(slugRef.current));
        if (undoPush) history.back();
        return;
      }
      takeReadFromHash();
      let prev = "";
      try {
        prev = new URL(e.oldURL).hash;
      } catch {}
      // Back on the ticket or alert a page was opened from: the page under it is the one from before, too.
      const from = cameFrom.current;
      if (from?.over === location.hash && pagedRef.current) {
        if (pageDirty.current && !window.confirm("Discard unsaved changes?")) return history.forward();
        returnTo.current(from);
      }
      if (isInboxAddress()) {
        // Put under a message that started the app: this entry becomes the Inbox, with the board under it.
        if (marker(history.state) === "list") {
          history.replaceState(null, "", hashFor(slugRef.current));
          cameFrom.current = null;
          changeRoutine(null);
          setPhoneTab("inbox");
          setMsgRoute(null);
          return setOpenId(null);
        }
        // Typed or an old link: the Inbox opens over the page it was opened on, without a step of its own for the
        // address. Over unsaved edits the page stays where it is and asks.
        inboxNext.current = true;
        if (!pageDirty.current) return history.back();
        history.replaceState(history.state, "", hashFor(slugRef.current));
      }
      settleMessagesEntry(history, location.hash, false);
      setMsgRoute(messagePageOf(location.hash));
      const chat = chatRoute();
      const kind = activityRoute();
      if ((chat || kind) && !layersLive(history.state)) {
        // Typed, a link, Forward onto a page that closed, or Back from an address opened over it: as with the Inbox, the
        // page opens again from the entry under this one. An entry a page left goes back over all of that page's: two of
        // them can have one address (the page and the ticket beside it), and a step between those says nothing.
        chatNext.current ??= chat;
        activityNext.current ??= kind;
        // A fresh chat link leaves the current page intact (ignorePop). Return to its entry before
        // openPage asks about edits, so Cancel keeps both the original address and Back step.
        const depth = layersOf(history.state).length;
        if (!pageDirty.current || (pagedRef.current && !depth)) return history.go(-(depth || 1));
        history.replaceState(history.state, "", hashFor(slugRef.current));
      } else if (chat || kind) {
        // Back from a ticket or an alert over the page: what it shows is still here.
        const under = history.state.ckUnder;
        if (typeof under === "string" && under !== slugRef.current) setSlug(under);
        setOpenId(null);
        stepped.current = false;
        writePageAddress();
      }
      if (activityNext.current) {
        askActivity({ kind: activityNext.current });
        activityNext.current = null;
      }
      if (chatNext.current) {
        askChat({ place: chatNext.current });
        chatNext.current = null;
      }
      if (inboxNext.current) {
        inboxNext.current = false;
        askInbox((n) => n + 1);
      }
      if (location.hash.startsWith("#/~")) return;
      const h = parseHash();
      if (h.slug) {
        named.current = h.slug;
        setSlug(h.slug);
      }
      setOpenId(h.ticket);
      stepped.current = false;
      // Back onto a page the board no longer has open (a reload, or an address typed over it).
      leaveOldPage();
    };
    const onPop = () => {
      if (!closing.current) return;
      closing.current = false;
      const h = parseHash();
      if (!h.ticket) return;
      history.replaceState(null, "", hashFor(h.slug));
      setOpenId(null);
    };
    // Changing the hash can emit popstate first. It isn't Back on the setup sheet.
    const beforePop = (event: PopStateEvent) => {
      const next = parseHash().slug;
      if (setupVisit.current && backLayersOpen() && next && next !== slugRef.current) event.stopImmediatePropagation();
    };
    navigation?.addEventListener("currententrychange", trackPush);
    window.addEventListener("popstate", beforePop, true);
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onPop);
    return () => {
      navigation?.removeEventListener("currententrychange", trackPush);
      window.removeEventListener("popstate", beforePop, true);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onPop);
    };
  }, [leaveSetup]);

  // Installed app (Android's back swipe): Back on the main screen shows a note first; a second Back closes the app.
  useEffect(() => startExitGuard({
    enabled: () => !framed && window.matchMedia("(display-mode: standalone)").matches,
    atMain: () => !location.hash.startsWith("#/~") && !parseHash().ticket && !anyLayerOpen(),
    warn: () => { toast(GUARD_NOTE, { ms: GUARD_MS }); },
  }), []);

  // Keep the URL in step with the board shown (replace, so switching boards doesn't pile up history).
  useEffect(() => {
    // The Chat page's address names no board: the one under it is put right when the page is left.
    if ((chatRoute() || activityRoute()) && layersOf(history.state).length) boardUnder.current ??= "*";
    if (slug && !location.hash.startsWith("#/~") && parseHash().slug !== slug) {
      // A page stays open (Schedules) or steps back by itself: its Back step is kept, and the address under it is put right then.
      const layers = history.state?.ckDepth === undefined ? layersOf(history.state) : [];
      if (layers.length) boardUnder.current ??= parseHash().slug;
      history.replaceState(layers.length ? { ckLayers: layers, ...(history.state.ckInbox ? { ckInbox: true } : {}) } : null, "", hashFor(slug, openId));
    }
  }, [slug]);

  // The ticket opened with Reply on its card or Answer in the Inbox: its chat puts the cursor in the message box once it
  // is loaded, then clears this. Opened with Check, Add keys or Connect a service it shows that card or box, with Open
  // plan the Tasks tab. Any other way of opening a ticket clears it too.
  const [writeIn, setWriteIn] = useState<string | null>(null);
  useEffect(() => setWriteIn((id) => (id === openId ? id : null)), [openId]);
  const openTicket = useCallback((id: string, board = slug, source: boolean | "inbox" | "message" = false, returns = false) => {
    if (fileDirty.current && board && location.hash !== hashFor(board, id)) {
      return leaveTicket.current(() => { fileDirty.current = false; dropTicketEdit.current?.(); openTicket(id, board, source, returns); });
    }
    setWriteIn(null);
    if (!board) return;
    const target = hashFor(board, id);
    if (location.hash === target) return;
    const origin = typeof source === "string" ? source : phoneRef.current ? history.state?.ckTicketFrom : undefined;
    // returns: closing it goes back to the page it was opened from, also when it is another board's.
    const ckDepth = origin || returns ? (history.state?.ckDepth ?? 0) + 1 : openDepth(history.state, parseHash().slug, board);
    // The page under the ticket stays open while a dialog over the ticket comes and goes.
    const kept = keptLayers(history.state);
    const state = { ckDepth, ckBoard: board, ...(origin ? { ckTicketFrom: origin } : messagesRoute(location.hash) ? { ckTicketFrom: "message" } : {}), ...(kept.length ? { ckLayers: kept } : {}) };
    if (framed || source || origin || pagedRef.current || kept.length) {
      // Setting location.hash fires popstate before replaceState can preserve the page underneath.
      const previous = location.href;
      history.pushState(state, "", target);
      hashMoved(previous);
      return;
    }
    location.hash = target;
    history.replaceState(state, "", target);
  }, [slug]);

  // Ticket ids in any text on the page link to their ticket (Markdown, TicketText): one shared finder asks the board.
  // One finder per board: the answer prefers the board shown, so an id on two boards is asked again after a switch.
  const ticketFind = useMemo(() => ticketFinder(async (ids) => (await api.lookupTickets(ids, slug)).tickets ?? {}), [slug]);
  const ticketLinks = useMemo<TicketLinks>(() => ({ ...ticketFind, open: openTicket, board: slug }), [ticketFind, openTicket, slug]);

  // The board's cards open their ticket (stable, so the memoised cards don't redraw on every render).
  const openCard = useCallback((id: string) => openTicket(id), [openTicket]);
  const answerCard = (id: string) => { openTicket(id); setWriteIn(id); };
  // Prev/next in the drawer: replace the history entry, so one Close or Back still returns to the board.
  // fresh: start a new prev/next order from the ticket's column as the board shows it now (after Done).
  // On a phone the step may come from a sheet's pick (Move to → Done): that sheet goes back over its own history entry
  // as it closes, so the URL is replaced only after that back step, on the ticket's own entry (backEntry.ts).
  const stepTicket = useCallback((id: string, fresh = false) => {
    afterBackSteps(() => {
      stepped.current = true;
      if (fresh) setNavOrder(null);
      history.replaceState(history.state, "", hashFor(slug, id));
      setOpenId(id);
    });
  }, [slug]);

  // A huddle badge or the Team page's meetings: open the ticket on its Huddle tab.
  const [huddleTab, setHuddleTab] = useState<{ id: string; n: number; huddleId?: string } | null>(null);
  const openHuddle = useCallback((id: string, huddleId?: string, fromTeam = false) => {
    setHuddleTab({ id, n: Date.now(), huddleId });
    if (id !== openId) openTicket(id, slug, fromTeam);
  }, [openId, openTicket, slug]);
  const { huddles, history: meetingHistory } = useBoardHuddles(slug);
  // The Team page's Start a meeting: a new ticket opens on its Huddle tab with this roster filled in.
  const [huddleSeed, setHuddleSeed] = useState<{ id: string; seed: HuddleSeed; n: number } | null>(null);

  // Close returns to the page beneath the ticket chain. Browser Back still steps through tickets.
  const closeTicket = useCallback(() => {
    if (framed) return closeFramedTicket(slug, openId);
    if (history.state?.ckRecap || (phoneRef.current && history.state?.ckTicketFrom && !history.state.ckDepth)) return history.back();
    const steps = closeSteps(history.state, slug);
    if (steps > 0) {
      closing.current = true;
      history.go(-steps);
    } else {
      history.replaceState(null, "", hashFor(slug));
      setOpenId(null);
    }
  }, [framed, slug, openId]);

  // Leaving a page with a ticket open over it (the icon column stays in reach on a computer): close the ticket
  // first, so its history entry and the page's go in order.
  const afterTicket = useRef<(() => void) | null>(null);
  const offTicket = useRef((fn: () => void) => fn());
  offTicket.current = (fn) => {
    if (!paged) return fn();
    withoutTicket(fn);
  };
  /** Closes the open ticket, then runs fn (at once when none is open). */
  const withoutTicket = (fn: () => void) => {
    if (!openId) return fn();
    afterTicket.current = fn;
    closeTicket();
  };
  useEffect(() => {
    if (openId || !afterTicket.current) return;
    const fn = afterTicket.current;
    afterTicket.current = null;
    fn();
  }, [openId]);

  // After the daemon restarts or the laptop wakes, events were missed: reload everything.
  // A daemon restart waits for a quiet moment (new work keeps going) or, at its backstop or after Restart now, holds
  // new runs on every board: the pill says which, so queued cards don't look stuck.
  const [restart, setRestart] = useState<RestartState>({ pending: false, waiting: 0 });
  useEffect(() => { api.restartState().then(setRestart).catch(() => {}); }, []);
  // The daemon keeps the Mac awake while work runs (board setting): said quietly in the running pill's tooltip.
  const [awake, setAwake] = useState(false);
  useEffect(() => { api.awakeState().then((s) => setAwake(s.held)).catch(() => {}); }, []);

  const newVersion = useNewVersion({
    // Typed or changed work the page itself knows of, the phone's search and chat, an open panel, a change on its way.
    // In the frame never by itself: the page around it loads the new version, and the frame with it (newVersion.ts).
    busy: () => framed || settingsDirty || ticketDirty || !!setup || changesUnderway() || phoneSearch || phoneTab === "ask" || !!panels.state.open || !!phonePanel,
    reload: () => {
      if (slug) keepPlace({ board: slug, tab: phoneTab, routine, team: teamPlace.current, dream: dreamDay, chat: chatPlace, filters: [...filters], tags: tagFilter } satisfies KeptPlace);
      keepPlacesForLoad();
      location.reload();
    },
  });
  const frameBusy = useRef(false);
  frameBusy.current = ticketDirty;
  useEffect(() => { if (framed) shareQuiet(() => frameBusy.current || changesUnderway()); }, []);
  useEffect(() => onReconnect(() => {
    void loadAvatars(true);
    api.restartState().then(setRestart).catch(() => {});
    // Back after a restart: a new version of this page loads at the next quiet moment, or at once after Update now.
    api.version().then((v) => {
      newVersion(v.version, versionRef.current?.version);
      setVersion(v);
    }, () => {
      // No answer about the name: the page's file is compared all the same.
      const was = versionRef.current?.version;
      newVersion(was ?? "", was);
    });
    api.awakeState().then((s) => setAwake(s.held)).catch(() => {});
    loadProfiles().catch(() => {});
    loadInbox();
    api.mcp().then(setMcp).catch(() => {});
    if (slug) {
      loadTickets(slug).catch(() => {});
      loadSchedules(slug);
      loadJobs(slug);
    }
  }), [slug, loadProfiles, loadInbox, loadSchedules, loadJobs, loadTickets]);

  inboxLists.current = { inbox, snoozed };
  // The Inbox's rows and its badge: a ticket with an urgent alert is one card, not a card and a row.
  const inboxAlerts = useAlertsView();
  const inboxRows = useInboxRows(inbox, snoozed, inboxAlerts.view);
  // The one "needs you" number: the top bar's "N need you", the app icon's badge (appBadge.ts) and anything else that
  // reacts to work waiting on the user read it from here.
  const needYou = inbox.length;
  useAppBadge(inboxLoaded && !framed ? needYou : null);
  // A snooze ends by itself: reload when the first one runs out (the server only counts it again then).
  useEffect(() => {
    if (!snoozed.length) return;
    const first = Math.min(...snoozed.map((i) => Date.parse(i.snoozedUntil!)));
    const timer = setTimeout(() => {
      loadInbox();
      if (slugRef.current) loadTickets(slugRef.current).catch(() => {});
    }, Math.min(Math.max(first - Date.now(), 0) + 1000, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [snoozed, loadInbox]);
  // A run that ends while this tab is hidden puts ✓ in the tab title for 10 seconds.
  const [ranOut, setRanOut] = useState(false);
  const ranOutTimer = useRef<ReturnType<typeof setTimeout>>();
  const onRunsEnded = useCallback(() => {
    if (!document.hidden) return;
    setRanOut(true);
    clearTimeout(ranOutTimer.current);
    ranOutTimer.current = setTimeout(() => setRanOut(false), 10_000);
  }, []);
  // Sounds on this device (Notifications window): a new urgent alert, a new "need you" from the same list as the number
  // above, and runs that finish on the board shown. The same pass over the tickets tells the tab title a run ended.
  const runTickets = useMemo(() => tickets.filter((t) => onBoard(t)), [tickets]);
  const beside = phoneTab === "chat" && !phone && !routine && !msgRoute ? chatPlace.ticket : null;
  useBoardSounds({ inbox: inboxLoaded && !framed ? inbox : null, alerts: framed ? null : inboxAlerts.view?.waiting ?? null, watching: slug && openId ? `${slug}/${openId}` : beside && `${beside.board}/${beside.id}`, tickets: framed ? NO_TICKETS : runTickets, board: slug, onRunsEnded });
  // Cards reaching Done on the board shown: the "shipped" and "landed" moments (ship/shipEvents.ts onShip).
  useShipEvents({ tickets: runTickets, board: slug });
  useEffect(() => () => clearTimeout(ranOutTimer.current), []);
  // Cards remember whether each ticket was working (Card.tsx): forget tickets no longer in the list.
  useEffect(() => {
    pruneCardMemory(tickets.length, () => new Set(tickets.map((t) => t.id)));
  }, [tickets]);
  useEffect(() => {
    if (!framed) document.title = `${ranOut ? "✓ " : ""}${needYou ? `(${needYou}) ` : ""}ckanban`;
  }, [needYou, ranOut]);

  // Another board: its own panels; a phone's full-screen panel closes.
  useEffect(() => { setPhonePanel(null); setPanelCommand(null); }, [slug]);

  // Board switching (B picker, [ ] prev/next, 1…9) leaves the open ticket: it belongs to the old board.
  const switchBoard = useCallback((to: string) => {
    if (to === slugRef.current) return true;
    if (!leaveSetup()) return false;
    // Switching boards replaces the URL silently, without the recap's hashchange.
    if (history.state?.ckRecap) closeRecap();
    setOpenId(null);
    setSlug(to);
    return true;
  }, [leaveSetup]);
  // Whether the Schedules page is on screen: a message and the phone's chat cover it without closing it.
  const routineShown = !!routine && !msgRoute && !(phone && phoneTab === "ask");
  // Only explicit board picks leave a message here. Ticket and chat results set their own destination.
  // On the Schedules page a pick changes whose items it shows and stays on the page and tab.
  const pickBoard = useCallback((to: string) => {
    if (routineShown && !allBoards && to === slugRef.current) return;
    leavePage.current(() => {
      if (!msgRoute) {
        if (!switchBoard(to)) return;
        setAllBoards(false);
        unlinkRoutine();
        if (!routineShown) setRoutine(null);
        setPhoneTab("board");
        return;
      }
      setAllBoards(false);
      // Let the picker close first, then let the hash handler check drafts and select the board.
      setPhoneTab("board");
      afterBackSteps(() => { location.hash = hashFor(to); });
    });
  }, [msgRoute, switchBoard, routineShown, allBoards]);
  // The remembered board may be gone (deleted, or another ckanban on this port): wait until the board list confirms it.
  const boardOf = (s: string | null) => profiles?.find((p) => p.slug === s) ?? ownBoards?.find((p) => p.slug === s) ?? null;
  const slugKnown = !!slug && !!boardOf(slug);
  const ownBoard = isOwnBoard(slug);
  useEffect(() => { if (ownBoard && !slugKnown) void loadProfiles().catch(() => {}); }, [slug]);
  // A teammate's own board shows as long as a ticket of it does. Then the page is on the board used last again.
  const ticketsOnly = ownBoard && !openId && !msgRoute && !framed && !(phone && phoneTab === "ask");
  useEffect(() => {
    // Its ticket is about to open.
    if (!ticketsOnly || !profiles || parseHash().ticket) return;
    const last = readLast();
    const to = profiles.find((p) => p.slug === last)?.slug ?? profiles[0]?.slug ?? null;
    if (!to && isOwnBoard(parseHash().slug)) history.replaceState(history.state, "", hashFor(null));
    setSlug(to);
  }, [ticketsOnly, profiles, slug]);
  const pickAllBoards = () => { if (!allBoards && routineShown) leavePage.current(() => { unlinkRoutine(); setAllBoards(true); }); };
  const {
    live, goOpen, closeGo,
  } = useAppKeys({
    board: slugKnown, chatOn: !!chatPage.state?.on, newTicket,
    // The Chat page has no floating chats: C goes to its message box.
    openChat: () => (chatShown ? document.querySelector<HTMLElement>(".chatp-chat .composer textarea")?.focus() : openAiChat()), openId, openPanel, phone, profileDialog, profiles,
    setBoardSwitcher, setCmdCard, setCommandBar, setMoveAsk, setNewTicket, setShortcuts,
    slug, switchBoard: pickBoard, tickets, off: framed, barless,
  });

  const runInTerminal = (text: string) => {
    openPanel("terminal");
    if (slug) setPanelCommand({ board: slug, text, n: Date.now() });
  };

  const dismiss = (key: string) => setDismissed((d) => {
    const next = new Set(d).add(key);
    saveDismissed(next);
    return next;
  });

  useEffect(() => {
    if (!slug || !slugKnown) return;
    // The frame's ticket can be another board's: the board used last stays the outer page's.
    if (!framed && !isOwnBoard(slug)) try {
      localStorage.setItem(LAST_PROFILE, slug);
    } catch {}
    setTickets([]);
    setDoneUnseen(0);
    setTagsUnseen([]);
    doneUnseenRef.current = 0;
    ticketsRef.current = [];
    donePaged.current = new Set();
    extraIds.current = new Set();
    setLoadedSlug(null);
    loadTickets(slug).catch(loadFailed);
    loadSchedules(slug);
    loadJobs(slug);
  }, [slug, slugKnown, loadSchedules, loadJobs, loadTickets]);

  useEffect(
    () =>
      subscribe((e) => {
        if (e.type === "avatars.updated") {
          void loadAvatars(true);
          return;
        }
        if (e.type === "mcp.updated") {
          setMcp(e.state);
          return;
        }
        if (e.type === "integration.updated" || (e.type === "loop.updated" && e.profile === slug)) {
          setAutoTick((n) => n + 1);
          return;
        }
        if (e.type === "restart.updated") {
          const { type: _type, ...state } = e;
          setRestart(state);
          return;
        }
        if (e.type === "update.updated") {
          const { type: _type, ...install } = e;
          setVersion((v) => (v ? { ...v, install } : v));
          return;
        }
        if (e.type === "ai-tools.updated") {
          setAiTools(e.tools);
          // The model lists may have changed with it.
          reloadProviders();
          return;
        }
        if (e.type === "awake.updated") {
          setAwake(e.held);
          return;
        }
        // An urgent message (or its reminder) from the helper: a toast on the board. Open goes straight to its ticket
        // (marking the message read through ?read=), or to the Inbox when it is about no one ticket.
        if (e.type === "helper.message") {
          if (framed) return;
          if ((e.level === "urgent" || e.level === "reminder") && messagesRoute(location.hash)?.id !== e.id) {
            const t = e.ticket;
            const go = () => { if (t && e.chat) location.hash = `${chatHash({ bot: e.chat, ticket: null })}?read=${encodeURIComponent(e.id)}&asks=${encodeURIComponent(`${t.board}/${t.ticketId}`)}`; else if (t) location.hash = `${hashFor(t.board, t.ticketId)}?read=${encodeURIComponent(e.id)}`; else askInbox((n) => n + 1); };
            toast(<><b>Urgent:</b> {e.oneLine}</>, { tone: "error", ms: 20_000, action: { label: "Open", run: go } });
          }
          return;
        }
        if (e.type === "profile.updated") {
          loadProfiles().catch(() => {});
          refreshInboxSoon();
          return;
        }
        // Only events that can change who needs the user reload the Inbox. Session and huddle changes are followed by the
        // ticket's own ticket.updated (server http.ts ssePayload), which carries its new attention.
        if (e.type === "ticket.updated" ? inboxMayChange(e.profile, e.ticket) : e.type === "ticket.deleted" && inboxHas(e.profile, e.id)) refreshInboxSoon();
        if (e.type === "schedule.updated" && e.profile === slug) refreshSchedulesSoon(slug);
        if (e.type === "job.updated" && e.profile === slug) {
          loadJobs(slug);
        }
        if (e.type === "ticket.updated" && e.profile === slug && e.ticket.scheduleId) refreshSchedulesSoon(slug);
        if (e.type === "ticket.updated" && e.profile === slug) {
          if (e.ticket.status === "done" && !ticketsRef.current.some((t) => t.id === e.ticket.id)) recountSoon(slug);
          setTickets((ts) => {
            const i = ts.findIndex((t) => t.id === e.ticket.id);
            const merged = { ...ts[i], ...e.ticket };
            // A finished ticket not loaded yet stays one of Done's unloaded cards.
            if (i < 0) return joinsBoard(e.ticket) ? [...ts, merged] : ts;
            // Claude moved it to another column (the board's own moves already show it there): show the move.
            if (boardColumnOf(ts[i]) !== boardColumnOf(merged)) {
              // Tracking only that the user just switched has its own message, so the card isn't marked as moved by a teammate.
              const mine = !!ts[i].tracking?.on !== !!merged.tracking?.on && isOwnAction(`${slug}/${merged.id}`);
              // Nor is a snooze that starts or ends (another page, or a tool): nobody moved the card.
              if (!mine && !onlySnoozed(ts[i], merged)) noteServerMove(merged.id, boardColumnOf(merged));
              // Reaching Done: its card is copied as it leaves, for the shipping moment (ship/).
              if (boardColumnOf(merged) === "done") markLeaving([merged.id]);
            }
            const next = ts.slice();
            next[i] = merged;
            return next;
          });
        }
        if (e.type === "session.updated" && e.profile === slug) {
          setTickets((ts) => ts.map((t) => (t.id === e.id ? { ...t, session: e.session } : t)));
        }
        if (e.type === "ticket.deleted" && e.profile === slug) {
          if (!ticketsRef.current.some((t) => t.id === e.id)) recountSoon(slug);
          setTickets((ts) => ts.filter((t) => t.id !== e.id));
        }
      }),
    [slug, loadProfiles, refreshInboxSoon, refreshSchedulesSoon, loadJobs, recountSoon],
  );

  const profile = useMemo(() => boardOf(slug), [profiles, ownBoards, slug]);
  /** Before there is a board: the Chat page, the Inbox and Team work already. */
  const noBoards = profiles?.length === 0 && !profile;
  const chatAlone = noBoards && !!chatPage.state?.on;
  const addTicket = () => (profile ? setNewTicket(true) : setProfileDialog("new"));
  // New ticket over a ticket of a teammate's own board: it goes on the board used last. Work gets there from the chat.
  useEffect(() => {
    if (!newTicket || !ownBoard || !profiles || botDraft?.profile === slug) return;
    const to = (profiles.find((p) => p.slug === readLast()) ?? profiles[0])?.slug;
    if (to && switchBoard(to)) return;
    setNewTicket(false);
    if (!to) setProfileDialog("new");
  }, [newTicket, ownBoard]);
  // Shared from another app (Android): wait for both destination lists.
  const share = useShareIn(!framed && (!!profile || noBoards) && !newTicket, (board) => {
    if (board && profiles?.some((p) => p.slug === board)) switchBoard(board);
    setNewTicket(true);
  }, { page: chatPage.state, board: profiles?.length ? (ownBoard ? profiles[0].slug : profile?.slug) : undefined, down: boardDown, chat: bot => void openMateChat(bot) });
  const answerReady = useSettled(!!share.ask);
  // A successful connectivity probe need not mean the event stream reconnected.
  // Retry missing destinations if the app first opened offline with a pending share.
  const lastConnection = useRef(downState);
  useEffect(() => {
    const previous = lastConnection.current;
    lastConnection.current = downState;
    if (previous === "up" || downState !== "up" || share.settled) return;
    if (!profiles) void loadProfiles().catch(loadFailed);
    if (!chatPage.state) chatPage.reload();
  }, [downState]);
  // First visit with no boards yet: open New board straight away (it lists recent Claude Code folders).
  const autoOpened = useRef(false);
  useEffect(() => {
    if (!share.settled || framed || profiles?.length !== 0 || autoOpened.current) return;
    autoOpened.current = true;
    // On the Chat page, or with a ticket open, nothing asks for a board.
    if (phoneTab === "board" && !openId) setProfileDialog("new");
  }, [profiles, share.settled]);

  // A new ticket whose save never got an answer: New ticket opens by itself with it, unless the board has it.
  const unsent = useUnsentTicket(!framed && share.settled && loadedSlug === slug && !!profile && !newTicket && !openId && !msgRoute && !profileDialog && !setup, (board) => {
    if (board !== slug && !switchBoard(board)) return;
    setNewTicket(true);
  });
  const resumeShare = newTicket && !botDraft && !unsent.found && share.resume;
  useEffect(() => {
    if (resumeShare) { setNewTicket(false); resumeShare(); }
  }, [resumeShare]);
  // Take over More's entry even while PhonePanels loads. Switching panels keeps this same step.
  useBackEntry(!!(phone && profile && phonePanel), () => setPhonePanel(null));
  useAlertShuts(() => setPhonePanel(null), phone && !!phonePanel);
  // Back does what the search's Done does. `keep`: a ticket opened from the results carries it, so Back returns to them.
  // A page in the board's place ends it, or the page's own Back step would no longer be the lowest.
  useEffect(() => { if (paged) setPhoneSearch(false); }, [paged]);
  useBackEntry(!!(phone && profile && phoneSearch && !paged), () => setPhoneSearch(false), { keep: true });
  // A tapped alert opens over the board, so the search closes first (its words stay): its Back step would do nothing
  // after the alert's. Under an open ticket or message it stays, for the Back that returns to the results.
  useAlertShuts(() => setPhoneSearch(false), phoneSearch && !openId && !msgRoute);
  const phoneAi = phoneChat && phoneChat.slug === slug ? phoneChat.id : askAi;
  /** The side chat of the open ticket (Ask aside, below). */
  const [sideChat, setSideChat] = useState<{ slug: string; ticketId: string; chat: QuickChat } | null>(null);
  useEffect(() => setSideChat((s) => (s && s.slug === slug && s.ticketId === openId ? s : null)), [slug, openId]);
  const sideFace = sideChat?.chat.face ?? null;
  const replyDots = useReplyDots(slug, (phone ? (phoneTab === "ask" ? phoneAi : null) : aiOpen) ?? sideFace);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === "visible") void loadAvatars(true); };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, []);
  const savedAvatars = useSavedAvatars();
  const ticketsLoaded = !!slug && loadedSlug === slug;
  const open = tickets.find((t) => t.id === openId) ?? null;
  // The frame: what the page around it asks and hears, and a ticket that went away while it was open here.
  const seenOpen = useRef("");
  if (open) seenOpen.current = hashFor(slug, open.id);
  const wentAway = framed && ticketsLoaded && !open && !!openId && seenOpen.current === hashFor(slug, openId);
  const nested = useTicketFrame(framed, { board: slug, id: openId, title: open?.title ?? null, dirty: ticketDirty,
    leave: ticketDiscard.leave, drop: () => dropTicketEdit.current?.(), onAnswer: setWriteIn });
  // The floating panel (computers) sits just left of the open ticket panel, whose width the drawer reports.
  const windowWidth = useWindowWidth();
  const [ticketWidth, setTicketWidth] = useState(0);
  // Left open on the board, it waits out of sight while the Chat page shows.
  const panelOpen = !!panels.state.open && !phone && !!profile && !barless;
  const shownTicketWidth = open && !phone ? ticketWidth : 0;
  // Mounted from the first time a panel shows, then only hidden, so shells, drafts and scroll survive closing it.
  const [panelSeen, setPanelSeen] = useState<string | null>(null);
  useEffect(() => {
    if (panelOpen && profile) setPanelSeen(profile.slug);
  }, [panelOpen, profile?.slug]);
  // How much of the window's right edge the ticket panel and the floating panel cover, in px: things floating at the
  // bottom right (the AI faces) read it as the CSS custom property --right-cover on the app root and sit left of it.
  const rightCover = shownTicketWidth + (panelOpen ? panelPlace(panels.state.width, windowWidth, shownTicketWidth).width : 0);
  // Keep Schedules at its pre-ticket width, even if the ticket squeezes an open side panel.
  const routinePanel = panelOpen && routineShown ? panelPlace(panels.state.width, windowWidth, 0).width : 0;
  const topbarRef = useRef<HTMLElement>(null);
  const [topbarBottom, setTopbarBottom] = useState(0);
  useEffect(() => {
    const el = topbarRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setTopbarBottom(Math.round(el.getBoundingClientRect().bottom)));
    ro.observe(el);
    // The sharing bar moves the whole page without a change of the top bar's own size.
    const bar = new MutationObserver(() => setTopbarBottom(Math.round(el.getBoundingClientRect().bottom)));
    bar.observe(document.documentElement, { attributeFilter: ["data-share-bar"] });
    return () => { ro.disconnect(); bar.disconnect(); };
  }, [barless]);
  // Opening a ticket (or having it open when it starts waiting) stops its "Your turn" pulse.
  useEffect(() => {
    if (openId) markOpened(openId);
  }, [openId, open?.attention?.since]);
  // The open ticket isn't "new" on the board, even when Claude moves it while you read it.
  useEffect(() => {
    if (openId) clearArrival(openId);
  }, [openId, open?.status]);

  /** Start a meeting from the Team page: always on a new ticket in Planning. Closing it returns to the page. */
  const startHuddle = async (seed: HuddleSeed) => {
    if (!profile) return;
    const who = "preset" in seed ? `@${mates?.teammates.find((m) => m.name === seed.preset)?.handle ?? seed.preset}` : null;
    let id: string;
    try {
      const t = await api.createTicket(profile.slug, {
        title: "template" in seed ? `Huddle: ${seed.template}` : `Huddle with ${who}`,
        body: `Started from the Team page: a huddle with ${who ?? `the ${"template" in seed ? seed.template : ""} squad`}. Say what it should work on.`, status: "planning",
      });
      setTickets((ts) => (ts.some((x) => x.id === t.id) ? ts : [...ts, t]));
      id = t.id;
    } catch (e) {
      tapFailed(e, "create the ticket");
      return;
    }
    setHuddleSeed({ id, seed, n: Date.now() });
    openHuddle(id, undefined, true);
  };
  /** What the side panel and the phone's panel screen show. */
  const panelProps = (p: Profile) => ({
    profile: p, pty: health?.pty ?? true, panels: barless ? { ...panels, state: { ...panels.state, open: null } } : panels, focus: panelFocus,
    command: panelCommand?.board === slug ? panelCommand : null, onCommandSent: () => setPanelCommand(null),
  });
  // The drawer has taken the Huddle tab request (as its first tab, or switched to it): forget it.
  useEffect(() => {
    if (huddleTab && open?.id === huddleTab.id) setHuddleTab(null);
  }, [huddleTab, open?.id]);
  const search = parseSearch(query);
  const q = search.text;
  // What is typed, as typed and without its #tags (chats have none): the chat line and "All boards" take it to ⌘K.
  const typedWords = query.trim().split(/\s+/).filter((w) => !w.startsWith("#")).join(" ");
  // The same list while its content is the same, so what shows it (every "+ tag") isn't drawn again with each change.
  const knownRef = useRef<TagCount[]>([]);
  const knownTags = useMemo(() => {
    const next = allTags(tagsUnseen, tickets);
    return JSON.stringify(next) === JSON.stringify(knownRef.current) ? knownRef.current : (knownRef.current = next);
  }, [tagsUnseen, tickets]);
  const tagsWanted = [...new Set([...tagFilter, ...typedTags(search.tags, knownTags)])];
  const tagKey = tagsWanted.join(",");
  const activeFilters = FILTERS.filter((f) => filters.has(f.id));
  // Tasks have no card unless shown on the board: a search that finds a hidden one shows its main ticket's card, "via" the task.
  const visibleTickets = runTickets;
  const { shown: shownTickets, via: viaNow, lead } = useMemo(() => searchBoard(tickets, (t) => !q || textMatch(t, q),
    (t) => hasTags(t, tagsWanted) && (!activeFilters.length || activeFilters.some((f) => f.test(t))), !!q, q),
  [tickets, query, tagKey, filters]);
  // The same Map while its content is the same (one shared empty Map without a search): a new one would redraw every card.
  const viaRef = useRef<Map<string, string>>(NO_VIA);
  if (!q || !viaNow.size) viaRef.current = NO_VIA;
  else if (!sameMap(viaRef.current, viaNow)) viaRef.current = viaNow;
  const searchVia = viaRef.current;
  const filtering = !!q || tagsWanted.length > 0 || activeFilters.length > 0;
  // While Done has cards left to load, the held ones below its last loaded page (families of open work, tickets opened
  // by link) wait for their page: the column draws its top in its final order, and pages only add below (donePaging.ts).
  // A search shows every match. donePaged changes only with the tickets, so `tickets` keeps this fresh.
  const doneWaiting = useMemo(() => (!filtering && doneUnseen > 0 ? doneNotDrawn(tickets, donePaged.current) : null), [tickets, filtering, doneUnseen]);
  const boardTickets = useMemo(() => (doneWaiting?.size ? shownTickets.filter((t) => !doneWaiting.has(t.id)) : shownTickets), [shownTickets, doneWaiting]);
  // The search also finds finished tickets Done hasn't loaded (the server looks through all of them).
  const [attempt, retryDone] = useState(0);
  // A new request is pending even during debounce, including when retyping a cleared query.
  const lookup = useMemo(() => slug && (q || tagKey) ? { board: slug, q, tagKey } : null,
    [slug, q, tagKey, attempt, ticketsLoaded]);
  // got: how many of the finished cards it finds were asked for so far; more: how many of them aren't loaded.
  const [result, setResult] = useState<{ request: NonNullable<typeof lookup>; failed: boolean; got: number; more: number }>();
  const doneStatus = !lookup ? "" : result?.request !== lookup ? "Searching Done…"
    : result.failed ? "Couldn’t search Done" : "";
  useEffect(() => {
    if (!lookup || !ticketsLoaded) return;
    const { board, q, tagKey } = lookup;
    const tags = tagKey ? tagKey.split(",") : [];
    let current = true;
    const timer = setTimeout(() => {
      api.searchDone(board, q, tags).then((page) => {
        if (!current) return;
        const more = unseenFound(page, ticketsRef.current, q, tags);
        takeExtra(board, page);
        setResult({ request: lookup, failed: false, got: FOUND_PAGE, more });
      }).catch(() => {
        if (current) setResult({ request: lookup, failed: true, got: 0, more: 0 });
      });
    }, 250);
    return () => { current = false; clearTimeout(timer); };
  }, [lookup, ticketsLoaded, takeExtra]);
  // A search can find more finished cards than one answer holds: Done counts the rest and loads them as it does its own.
  const foundMore = lookup && result?.request === lookup && !activeFilters.length ? result.more : 0;
  // Known only once Done was searched too. The tiles then fold (Board) and one row over them says it (ChatLine).
  const noneFound = filtering && ticketsLoaded && !doneStatus && shownTickets.length + foundMore === 0;
  const [foundLoading, setFoundLoading] = useState(false);
  const loadMoreFound = useCallback(() => {
    if (!result || foundLoading) return;
    const { request, got } = result;
    const tags = request.tagKey ? request.tagKey.split(",") : [];
    setFoundLoading(true);
    api.searchDone(request.board, request.q, tags, got).then((page) => {
      const more = page.tickets.length ? unseenFound(page, ticketsRef.current, request.q, tags) : 0;
      takeExtra(request.board, page);
      setResult((r) => (r?.request === request ? { ...r, got: got + FOUND_PAGE, more } : r));
    }).catch((e) => toast(`Couldn't load more of Done: ${(e as Error).message}`, { tone: "error", quiet: true })).finally(() => setFoundLoading(false));
  }, [result, foundLoading, takeExtra]);
  // A click on a card's tag: only that tag, with the words typed beside it kept.
  const showTag = (tag: string) => { setTagFilter([tag]); setQuery(typedWords); };
  // Prev/next walk the visible tickets of the column the drawer opened in, in its order at that time, so
  // moving the open ticket (e.g. Planning to Done) keeps Next in Planning, and the ends of the column stop
  // there. Stepping keeps that order; deleted tickets are skipped.
  const openColumn = open ? boardColumnOf(open) : null;
  const liveOrder = useMemo(() => (openColumn ? { column: openColumn, ids: columnOrder(shownTickets, openColumn, lead) } : null), [shownTickets, openColumn, lead]);
  const orderMissing = !!openId && !navOrder?.ids.includes(openId);
  useEffect(() => {
    if (!openId) setNavOrder(null);
    else if (!stepped.current || orderMissing) setNavOrder(liveOrder);
  }, [openId, orderMissing, tickets.length > 0]);
  // navOrder is null until the effect above runs (and whenever no ticket is open): fall back to the live order.
  const navIn = orderMissing ? liveOrder : navOrder ?? liveOrder;
  const { prev: prevId, next: nextId } = useMemo(() => (open && navIn ? columnNeighbours(navIn.ids, navIn.column, open.id, tickets) : { prev: null, next: null }),
    [open?.id, navIn, tickets]);
  // Marked Done: the next card of the column the ticket is in now. Worked out only when asked (one pass over the board).
  const shownRef = useRef({ shownTickets, lead });
  shownRef.current = { shownTickets, lead };
  const afterDone = useCallback((id: string) => nextInColumn(shownRef.current.shownTickets, id, shownRef.current.lead), []);
  const perBoard = useMemo(() => {
    const m = new Map<string, number>();
    for (const i of inbox) m.set(i.profile, (m.get(i.profile) ?? 0) + 1);
    return m;
  }, [inbox]);

  // Without an order the server puts the ticket where a column entry goes (e.g. top of Done).
  // "Move to board" in the ticket menu: the other boards; the ticket leaves this board and shows up in the target's Backlog.
  const moveTo = useMemo(() => ({
    boards: (profiles ?? []).filter((p) => p.slug !== slug).map((p) => ({ slug: p.slug, name: p.name })),
    onMove: async (id: string, to: { slug: string; name: string }) => {
      try {
        const t = await api.moveTicketToBoard(slug!, id, to.slug);
        toast(<>Moved to {to.name}, in its Backlog: <b>{t.title}</b></>);
        return true;
      } catch (e) {
        tapFailed(e, "move", ticketsRef.current.find((t) => t.id === id)?.title ?? "the ticket", ` to ${to.name}`);
        return false;
      }
    },
  }), [profiles, slug]);

  const track = useTracking({ inbox, loadInbox, loadTickets, setTickets, slugRef, tickets });
  const { bringBack, inboxSnooze } = useSnooze({ loadInbox, loadTickets, profileName: profile?.name ?? "", setInbox, setSnoozed, setTickets, slug, slugRef, snoozed, tickets, track });
  /** The board's and the ticket's switch: off is Bring back, which also ends a snooze. */
  const trackHere = (board: string, id: string, on: boolean) => (on ? track(board, id, true) : bringBack(board, id));
  const suggestions = useSuggestions(ownBoard ? null : slug);
  const {
    markDone, move, parkAsk, pin, setParkAsk, togglePin,
  } = useCardMoves({
    bringBack, live, loadTickets, setTickets, slug, slugRef, tickets,
  });
  live.current = { openChat: () => openAiChat(), profiles, tickets, markDone, togglePin, openInbox: () => openInboxByKey(true), openTeam: () => openTeam(),
    goPage: (page) => goPage(page), addNew: () => addNew(), needsYou: () => { if (boardShown) toggleFilter("you"); },
    search: () => {
      // Team and Memory: their own Find box, when it is on screen (Team has one from 13 teammates).
      const find = isPage(phoneTab) && !routine && !msgRoute && !openId
        && [...document.querySelectorAll<HTMLInputElement>(".team-page :is(.tp-find, .mem-find)")].find((el) => !el.closest("[hidden]"));
      if (find) return find.focus();
      showPhoneTab("board");
      if (phone) setPhoneSearch(true);
      requestAnimationFrame(() => searchRef.current?.focus());
    } };

  const mcpAttention = mcp?.servers.filter((s) => s.attention).length ?? 0;
  const scheduleFails = schedules?.failures ?? 0;
  // A missing Claude Code has its own red strip (ClaudeSignInStrip: checked every 10 minutes, How to fix), not this banner.
  // gh is only of use for a folder with an online copy, so the board asks about the folder only where gh is missing.
  const askRepo = health?.git && !health.gh && profile?.path || null;
  const [online, setOnline] = useState<string | null>(null);
  useEffect(() => {
    if (!askRepo) return;
    let live = true;
    api.versionHistory(askRepo).then((v) => { if (live) setOnline(v.repo === "remote" ? askRepo : null); }, () => {});
    return () => { live = false; };
  }, [askRepo]);
  const missing = !health || !profile ? null : !health.git ? "git" : askRepo && online === askRepo ? "gh" : null;
  // Every active ticket run (chat replies and Planning too); slots: the working runs, as the server counts them.
  const running = useMemo(() => runCounts(tickets, huddles), [tickets, huddles]);
  // A huddle that has sat finished-looking for hours asks "Finished?" and stops counting as live.
  useHuddleIdleTick();
  const liveHuddles = liveHuddleCount(huddles);
  // Lessons the board saved on its own since the user last looked (Memory, Clean-up and changes).
  const [learnedNew, setLearnedNew] = useState(0);
  useEffect(() => {
    setLearnedNew(0);
    if (!slug) return;
    const load = () => api.learnedCount(slug).then((v) => setLearnedNew(v.newCount), () => {});
    load();
    return subscribe((e) => {
      if (e.type === "learned.updated" && (e.profile === slug || e.profile === null)) load();
    });
  }, [slug]);
  const queued = useMemo(() => visibleTickets.filter((t) => t.status === "ready" || waitsForSlot(t)).length, [visibleTickets]);

  const updateKey = `update:${version?.latest}`;
  const pill = !boardDown && !phone && version?.install.state !== "installed" && restartPill(restart);
  const pathKey = `path:${missing}`;
  const folderKey = `folder:${profile?.slug}`;
  const toggleFilter = (id: FilterId) => setFilters((f) => {
    const next = new Set(f);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  // One entry per menu item; the phone Menu (PhoneNav.tsx) and the desktop ⋯ each pick theirs. Everything else is in ⌘K.
  const showQuickChats = phone && !!profile && chatPage.state?.on === false;
  const quickReply = showQuickChats && replyDots.fresh.size > 0;
  const teamNews = huddlesLive(liveHuddles);
  const menuItems: MenuItem[] = [
    {
      label: "Team", icon: <TeamIcon />,
      onSelect: () => openTeam(liveHuddles && phoneTab !== "team" ? { action: "huddles" } : undefined),
      badge: teamNews && <span className="need-chip">{teamNews}</span>,
    },
    ...(showQuickChats ? [{
      label: "Quick chats", icon: <ChatIcon />, onSelect: () => setChooseChat(true),
      badge: quickReply && <span className="pn-dot" role="img" aria-label="New reply" />,
    }] : []),
    ...(profile ? [
      { label: "Terminal", icon: <TerminalIcon />, onSelect: () => openPanel("terminal") },
      { label: "Files", icon: <FolderIcon />, onSelect: () => openPanel("files") },
      {
        label: "Schedules", icon: <ClockIcon />, onSelect: () => openSchedules(),
        title: scheduleFails ? `${scheduleFails} schedule${scheduleFails === 1 ? "" : "s"} could not start their last run`
          : "Upcoming one-time jobs and recurring tickets",
        badge: scheduleFails > 0 ? <span className="need-chip">{scheduleFails} failed</span>
          : schedules && schedules.total > 0 ? <span className="muted small">{schedules.enabled} active</span> : null,
      },
      {
        label: "Memory", icon: <MemoryIcon />, onSelect: () => openMemory(), title: "What your teammates know",
        badge: learnedNew > 0 ? <span className="need-chip" aria-label={lessonsText(learnedNew)}>{learnedNew} new</span> : null,
      },
      { label: "Dreaming", icon: <MoonIcon />, onSelect: () => openDreaming(), title: "What the night learned from your boards, each change with Undo" },
      {
        label: "Snippets", icon: <AtIcon />, onSelect: () => setSnippetsOpen(true),
        title: "Reusable prompt text: type @name in a ticket or the chat to insert it",
      },
    ] : []),
    ...(phone && !framed ? [{ label: "Browser", icon: <WindowIcon />, onSelect: () => setWebOpen(true), title: "Look at a web page" }] : []),
    {
      label: "Connections", keys: goKeys("connections"), icon: <PlugIcon />, onSelect: () => showPhoneTab("connections"),
      title: menuTabSays(mcpAttention, 0, null) ?? "Services your teammates can use, like Notion or Linear",
      badge: mcpAttention > 0 ? <span className="need-chip">{mcpAttention} to fix</span> : null,
    },
    ...(profile ? [{ label: "Board settings", icon: <SlidersIcon />, onSelect: () => showPhoneTab("settings") }] : []),
    { label: "Phone access", icon: <DeviceIcon />, onSelect: () => setPhoneAccess(true), title: "Open this board from your phone, over Tailscale or at your own web address" },
    { label: "Notifications", icon: <BellIcon />, onSelect: () => setNotifications(true), title: `Who tells you what needs you, and where: this ${machine()}, your phone, ntfy` },
    { label: "Keyboard shortcuts", keys: ["?"], icon: <KeyboardIcon />, onSelect: () => setShortcuts(true) },
    { label: "Report a bug", icon: <BugIcon />, onSelect: () => setBugReport(true) },
  ];
  const browsersTitle = "Add board browsers, sign in, and pick which browsers each board uses";
  // The desktop top bar's ⋯: what has no button of its own there or in the icon column.
  const desktopMore = menuItems.filter((it) => !["Team", "Terminal", "Files", "Schedules", "Memory", "Dreaming", "Board settings"].includes(it.label));
  // The Chat page has no Browsers button, so it is in its ⋯.
  const chatMore = desktopMore.flatMap((it) => (it.label === "Connections"
    ? [it, { label: "Browsers", icon: <GlobeIcon />, onSelect: () => setBrowsersOpen(true), title: browsersTitle }] : [it]));
  const menuFooter = version && version.version !== "dev" ? `ckanban v${version.version} · by Leo` : "by Leo";
  const {
    inboxDone, inboxSnoozeAll, inboxTrack, openFrom: openInboxTicket,
  } = useInboxActions({
    loadInbox, loadTickets, move, setInbox, setSlug, setSnoozed, setTickets, slug, slugRef, tickets, track,
    openTicket: (id, board) => openTicket(id, board, phone && (msgRoute ? "message" : "inbox"), !phone && !msgRoute && paged),
  });

  /**
   * A dialog's link to a ticket on any board: the dialog closes, and the ticket opens once its Back steps are
   * gone, or a phone's Back would do nothing first (backEntry.ts).
   */
  const openFromDialog = (close: () => void) => (board: string, id: string) => {
    close();
    afterBackSteps(() => {
      if (board !== slug && !switchBoard(board)) return;
      openTicket(id, board);
    });
  };
  /** A shared ticket of any board, from the bar, the banner or their list. */
  const openShared = openFromDialog(() => {});
  const openFrom = (board: string, id: string) => {
    if (board === slug || leaveSetup()) openInboxTicket(board, id);
  };

  // The one-time notice about alerts waits for this board's first ticket that finished or needs the user (noticeDue).
  // Never beside this device's own question about alerts (PushPrompt): after its answer or a minute of waiting.
  const [asksAlerts, setAsksAlerts] = useState(true);
  const noticeShown = !asksAlerts && !!helper.status?.notice && ticketsLoaded && noticeDue(tickets, doneUnseen);
  // The helper's part of the Inbox (helper.ts): its status line, Should have pinged me.
  const inboxHelper: InboxHelper | undefined = helper.status ? {
    status: helper.status,
    notice: noticeShown,
    onShouldHavePinged: (i) => void helperApi.shouldHavePinged(i.profile, i.id).then(
      () => toast("Thanks. I noted that you want to hear about these sooner.", { tone: "ok" }),
      (e) => toast((e as Error).message, { tone: "error" }),
    ),
    onNoticeSeen: () => void helperApi.noticeSeen().then(setHelperStatus, () => {}),
  } : undefined;
  // Both layouts use InboxPage with the same entries and actions.
  const inboxProps = {
    items: inbox, rows: inboxRows, alerts: inboxAlerts, snoozed, helper: inboxHelper, inboxState, retryInbox,
    onPick: (i: InboxItem) => {
      openFrom(i.profile, i.id);
      if (opensTasks(i.attention)) setWriteIn(i.id);
    },
    onAnswer: (i: InboxItem) => { openFrom(i.profile, i.id); setWriteIn(i.id); },
    onMarkDone: (i: InboxItem) => { inboxRows.settle(i); void inboxDone(i); },
    onSnooze: (i: InboxItem, on: boolean, len?: SnoozeLength) => void inboxSnooze(i, on, len),
    onSnoozeAll: (l: InboxItem[]) => void inboxSnoozeAll(l),
    onTrack: (i: InboxItem) => { inboxRows.settle(i); void inboxTrack(i); },
  };
  // A navigation tab. A message's page covering the tabs is left by Back first, so no step of it stays behind.
  const showPhoneTab = (t: PhoneTab) => {
    if (framed && t !== "board" && t !== "ask") return frameGo({ page: t });
    if (phone && t === "chat") return openChatPage();
    if ((!phone && t === "inbox") || t === "settings" || t === "connections") return openPage(t, () => {});
    leavePage.current(() => {
      if (!msgRoute) return toTab.current(t);
      tabNext.current = t;
      leaveMessage();
    });
  };
  const tabNext = useRef<PhoneTab | null>(null);
  const leaveMessage = () => { if (backFromMessage(history) === "replace") hashMoved(); };
  useEffect(() => {
    const t = tabNext.current;
    if (!t) return;
    if (msgRoute) return leaveMessage(); // One message opened over another.
    tabNext.current = null;
    withoutTicket(() => toTab.current(t));
  }, [msgRoute]);
  const toTab = useRef((_t: PhoneTab) => {});
  toTab.current = (t) => offTicket.current(() => {
    cameFrom.current = null;
    setRoutine(null);
    // The Chat page only hides the panel: it is back on the board.
    if (!phone && panels.state.open && !(barless && t === "board")) panels.close();
    setPhoneTab(t);
  });
  /**
   * Opens a page from a button, key or link and notes where from, so Back returns there. `show` tells the page
   * what to show. From a ticket or an alert the page gets an entry of its own above that one.
   */
  const openPage = (page: Exclude<PhoneTab, "board"> | Routine, show: () => void) => {
    if (framed && page !== "ask") return frameGo({ page });
    // Schedules and Automations are two tabs of one page: going from one to the other is no step.
    const here = isRoutine(page) ? !!routine : phoneTab === page && !routine;
    const over = msgRoute || openId ? location.hash : null;
    const go = () => {
      if (!here || over) {
        cameFrom.current = { tab: phoneTab, routine, team: teamPlace.current, over, prev: paged ? cameFrom.current : null };
      }
      if (over) {
        // Only the page's own layer goes along (always the lowest): a teammate open under the ticket closes with it.
        const previous = location.href;
        history.pushState(pageAgainState(history.state), "", hashFor(slug));
        hashMoved(previous);
      }
      changeRoutine(isRoutine(page) ? page : null);
      setPhonePanel(null);
      if (!phone && !isRoutine(page) && page !== "chat" && panels.state.open) panels.close();
      show();
      setPhoneTab(isRoutine(page) ? "board" : page);
    };
    // The page itself asks about its own unsaved edits when it is only told to show something else.
    if (here && !isRoutine(page)) over ? afterBackSteps(go) : go();
    else leavePage.current(() => (over ? afterBackSteps(go) : go()));
  };
  // Ask aside: the side chat opens in its own ticket, beside the chat or in its place, and goes with the ticket.
  const sideActions = useRef({ open: (_c: QuickChat) => {}, add: (_id: string, _text: string) => {} });
  sideActions.current = {
    open: (chat) => {
      const ticketId = chat.side?.ticketId;
      if (!slug || !ticketId) return;
      // Asked in a task's sheet: that task's own page has the room.
      if (ticketId !== openId) openTicket(ticketId);
      setSideChat({ slug, ticketId, chat });
    },
    add: (id, text) => {
      if (!slug) return;
      setSideChat(null);
      if (!phone) setAiOpen(null);
      quoteIntoTicket(slug, id, text);
      if (id !== openId) openTicket(id);
    },
  };
  const sideChats = useMemo(() => ({
    open: (c: QuickChat) => sideActions.current.open(c),
    add: (id: string, text: string) => sideActions.current.add(id, text),
  }), []);
  const openActivity = (kind: Filter = "all") => {
    if (framed) return frameGo({ page: "activity", sent: kind === "sent" });
    openPage("activity", () => setActivity(new HistoryList(kind)));
  };
  useEffect(() => { if (activityAsked) openActivity(activityAsked.kind); }, [activityAsked]);
  /** The Inbox over whatever is open: Back returns there. */
  const openInbox = () => openPage("inbox", () => {});
  useEffect(() => { if (inboxAsked) openInbox(); }, [inboxAsked]);
  /** Opened by I, or by ⌘K's Open Inbox (`key` false: perhaps tapped, so not on a touch screen): the first row gets the keyboard. */
  const [inboxFocus, setInboxFocus] = useState(0);
  const openInboxByKey = (key: boolean) => {
    if (!phone && (key || !matchMedia(TOUCH_QUERY).matches)) setInboxFocus((n) => n + 1);
    openInbox();
  };
  openRoutine.current = (page, link) => openPage(page, () => { if (link) setRoutineItem(() => link); });
  const openTeam = (r: TeamRequest = { action: "show", view: "teammates" }) => {
    if (framed) return frameGo({ page: "team", request: r });
    // Already on Team: the teammate opens over its cards, so Back shows them again.
    const cards = phoneTab === "team" && !routine && !msgRoute && !openId;
    openPage("team", () => setTeamRequest({ ...r, ...(r.action === "open" && cards ? { cards } : {}), n: Date.now() }));
  };
  // Loaded by itself for a new version (newVersion.ts): the page that was open, and the board's filters.
  const [placeKept] = useState(() => { takePlacesAfterLoad(); return takePlace<KeptPlace>(); });
  const placed = useRef(false);
  useEffect(() => {
    if (placed.current || !profile) return;
    placed.current = true;
    if (!placeKept || placeKept.board !== slug) return;
    setFilters(new Set(placeKept.filters));
    setTagFilter(placeKept.tags);
    // A ticket or an alert in the address covers it.
    if (openId || msgRoute) return;
    afterBackSteps(() => {
      if (placeKept.routine) setRoutine(placeKept.routine);
      else if (placeKept.tab === "team") openTeam(placeKept.team);
      else if (placeKept.tab === "memory") openMemory();
      else if (placeKept.tab === "chat") openChatPage(placeKept.chat);
      else if (placeKept.tab === "dreaming") openPage("dreaming", () => setDreamDay(placeKept.dream ?? null));
      else if (placeKept.tab !== "board") showPhoneTab(placeKept.tab);
    });
  }, [profile]);
  /** The board itself is on screen: no page, alert or ticket over it. */
  const boardShown = phoneTab === "board" && !routine && !msgRoute && !openId;
  /** The page on screen that has a New button of its own (Shift+N presses it). */
  const newOn = msgRoute || openId ? null : routine ?? (phoneTab === "team" ? "team" as const : null);
  const onSquads = () => teamPlace.current.action === "show" && teamPlace.current.view === "squads";
  const addNew = () => {
    if (newOn === "team") {
      // No button while editing a squad. A teammate's own page still accepts Shift+N.
      if (onSquads()) document.querySelector<HTMLButtonElement>(".team-page [data-new-squad]")?.click();
      else openTeam({ action: "new" });
    }
    // It may be off while the list loads: then the key does nothing.
    else if (newOn) document.querySelector<HTMLButtonElement>(".routine-page [data-new]")?.click();
    return !!newOn;
  };
  /**
   * G then a letter: the same handlers as the icon column and top bar buttons. Those can't be reached with a ticket open, so
   * these also take the ticket out of the way (Memory, Dreaming and a new Schedules tab do by themselves, and Back returns
   * to it), and ask first when its description has unsaved edits.
   */
  const goPage = (page: GoPage) => ticketDiscard.leave(() => {
    // The dropped edit's own Back step goes before the page's comes.
    if (ticketDirty) { dropTicketEdit.current?.(); return afterBackSteps(() => showPage(page)); }
    showPage(page);
  });
  const showPage = (page: GoPage) => {
    switch (page) {
      case "memory": return openMemory();
      case "chat": return openChatPage();
      case "dreaming": return openDreaming();
      case "schedules": return routine === "schedules" ? withoutTicket(() => openSchedules()) : openSchedules();
      case "automations": return routine === "automations" ? withoutTicket(() => setRoutine("automations")) : setRoutine("automations");
      case "usage": return withoutTicket(() => setUsageRequest({ at: Date.now() }));
      default: return withoutTicket(() => showPhoneTab(page));
    }
  };
  const openMemory = () => openPage("memory", () => {});
  const openDreaming = () => openPage("dreaming", () => setDreamDay(null));
  // The ticket beside the chat leads to another page (TicketFrame.tsx passes it on).
  const onFrameGo = useRef((_go: FrameGo) => {});
  onFrameGo.current = (go) => {
    if (go.page === "activity") openActivity(go.sent ? "sent" : "all");
    else if (go.page === "team") openTeam(go.request);
    else if (go.page === "schedules") { if (go.bot) setRoutineBot(go.bot); openSchedules(go.ticket ?? null); }
    else if (go.page === "automations") openAutomations(go.loop ?? undefined);
    else if (go.page === "dreaming") openDreaming();
    else if (go.page === "chat" && go.bot) void openMateChat(go.bot);
    else showPhoneTab(go.page);
  };
  useEffect(() => {
    const on = (e: Event) => onFrameGo.current((e as CustomEvent<FrameGo>).detail);
    window.addEventListener(FRAME_GO, on);
    return () => window.removeEventListener(FRAME_GO, on);
  }, []);
  const openChatPage = (place?: ChatPlace) => {
    if (chatPage.state?.on !== false) openPage("chat", () => { if (place || phone) setChatPlace(place ?? NO_PLACE); });
  };
  /** A ticket found with ⌘K on the Chat page, on any board. The page stays: the ticket opens as from its own rows. */
  const openOnChatPage = (id: string, board: string, inChat: boolean) => {
    // Beside the chat the frame asks about unsaved edits. A jump into a chat doesn't reach the frame: over the page.
    if (chatShown && !phone && !inChat) setChatPlace((p) => ({ ...p, ticket: { board, id } }));
    else openTicket(id, board, true, true);
  };
  useEffect(() => { if (chatAsked) openChatPage(chatAsked.place); }, [chatAsked]);
  /** A teammate's chat on the Chat page. One made a moment ago may not be in the list yet: read it again first. */
  const openMateChat = async (requested?: string | null) => {
    const bot = requested || chatPage.state?.chats[0]?.bot;
    if (!bot) return openChatPage();
    if (framed) return frameGo({ page: "chat", bot });
    try {
      if (!chatPage.state?.chats.some((c) => c.bot === bot)) chatPage.put(await api.chatPage());
      openChatPage({ bot, ticket: null });
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    }
  };
  /** A quick chat of any board, from "What used the 5 hours": it opens once that board is shown. */
  const [chatWanted, setChatWanted] = useState<{ board: string; chat: QuickChat } | null>(null);
  useEffect(() => {
    if (!chatWanted || chatWanted.board !== slug) return;
    // The chat of a teammate that is gone shows in the window of the one asked by default.
    const face = !chatWanted.chat.face || chatWanted.chat.goneTeammate ? askAi : chatWanted.chat.face;
    if (!face) return;
    setChatWanted(null);
    // The Chat page has no chat windows: they float over the board.
    if (!phone && phoneTab === "chat") showPhoneTab("board");
    sideActions.current.open({ ...chatWanted.chat, face });
  }, [chatWanted, slug, askAi]);
  /** A row of "What used the 5 hours": its ticket or chat, on any board. */
  const openUse = async (to: UseTarget) => {
    if (to.kind === "ticket") return openShared(to.board, to.id);
    if (to.kind === "chatPage") {
      if (!chatPage.state?.on) return void toast("The Chat page is off. Turn it on under Team, Defaults.");
      return afterBackSteps(() => void openMateChat(to.bot));
    }
    try {
      const chat = await api.chat1(to.board, to.id);
      if (chat.ticketId) return openShared(to.board, chat.ticketId);
      afterBackSteps(() => { if (switchBoard(to.board)) setChatWanted({ board: to.board, chat }); });
    } catch (e) {
      toast(`Couldn't open the chat: ${(e as Error).message}`, { tone: "error" });
    }
  };
  // Switched off while it was open: the board.
  useEffect(() => { if (chatPage.state?.on === false && phoneTab === "chat") setPhoneTab("board"); }, [chatPage.state?.on, phoneTab]);

  // ⌘K actions run the same handlers as their buttons, keys and menu items. An open ticket's own entries come first
  // (ticketActions.ts); with a card focused on the board, that card's.
  const cardTicket = !openId && cmdCard ? tickets.find((t) => t.id === cmdCard) ?? null : null;
  const cardActions: CommandAction[] = cardTicket ? [
    ...(cardTicket.status !== "done" || cardTicket.pinnedAt ? [{ id: "card-pin", label: cardTicket.pinnedAt ? "Unpin" : "Pin to top", hint: cardTicket.title, keys: ["P"], run: () => togglePin(cardTicket.id) }] : []),
    { id: "card-move", label: "Move to a column…", hint: cardTicket.title, keys: ["M"], run: afterBar(() => setMoveAsk(cardTicket.id)) },
    ...(cardTicket.status === "review" ? [{ id: "card-done", label: "Mark done", hint: cardTicket.title, keys: ["D"], run: afterBar(() => markDone(cardTicket.id)) }] : []),
    { id: "card-delete", label: "Delete ticket…", hint: cardTicket.title, run: afterBar(() => setDeleteAsk(cardTicket.id)) },
  ] : [];
  const boardTagNames = knownTags.map((t) => t.name);
  const commandActions: CommandAction[] = [
    ...(commandBar && openId ? ticketActions() : []),
    ...cardActions,
    ...(profile ? [
      { id: "new", label: "New ticket", keys: ["N"], icon: <PlusIcon size={14} />, run: () => setNewTicket(true) },
      ...(barless ? [] : [{ id: "dock", label: "Open terminal", keys: ["Ctrl", "`"], icon: <TerminalIcon size={14} />, hint: "in the board folder", run: () => openPanel("terminal") },
      { id: "files", label: "Open files", keys: ["F"], icon: <FolderIcon size={14} />, hint: "in the board folder", run: () => openPanel("files") }]),
      // A chat with any teammate, floating or not, and the chooser.
      ...(floatingAis.ais ?? []).map((a) => ({
        id: `chat-${a.id}`, label: `Chat with ${aiName(a, savedAvatars)}`, icon: <ChatIcon size={14} />,
        hint: phone && chatPage.state?.on && replyDots.fresh.has(a.id) ? "new reply" : cantLine(a) ?? (phone ? "full screen" : a.floating ? "floating" : "not floating"),
        ...(askAi === a.id && !phone ? { keys: ["C"] } : {}), run: () => (chatShown && a.id.startsWith("teammate:") ? void openMateChat(a.id.slice("teammate:".length)) : openAiChat(a.id)),
      })),
      { id: "ai-chooser", label: "Choose floating chats…", icon: <ChatIcon size={14} />, hint: "which teammates float, their order", run: () => setAiChooser(true) },
    ] : []),
    ...(profile ? [
      { id: "board", label: "Board", keys: goKeys("board"), icon: <BoardIcon size={14} />, run: () => goPage("board") },
      ...(chatPage.state?.on ? [{ id: "chat-page", label: "Open Chat", keys: goKeys("chat"), icon: <ChatIcon size={14} />, hint: chatSays(chatPage.state.fresh) ?? "your teammates, on all boards", run: () => openChatPage() }] : []),
      { id: "team", label: "Open Team", keys: ["T"], icon: <TeamIcon size={14} />, hint: "teammates, squads, defaults", run: () => openTeam() },
      { id: "memory", label: "Open Memory", icon: <MemoryIcon size={14} />, hint: learnedNew ? lessonsText(learnedNew) : "what your teammates know", keys: goKeys("memory"), run: () => openMemory() },
      { id: "dreaming", label: "Open Dreaming", icon: <MoonIcon size={14} />, hint: "what the night learned and changed", keys: goKeys("dreaming"), run: () => openDreaming() },
      { id: "huddles", label: liveHuddles ? `Huddles (${liveHuddles} live)` : "Huddles", icon: <TeamIcon size={14} />, hint: "in Team", run: () => openTeam({ action: "huddles" }) },
      { id: "new-teammate", label: "Add teammate…", ...(newOn === "team" && !onSquads() ? { keys: ["Shift", "N"] } : {}), icon: <PlusIcon size={14} />, run: () => openTeam({ action: "new" }) },
    ] : []),
    { id: "inbox", label: "Open Inbox", words: "Alerts", icon: <InboxIcon size={14} />, hint: "alerts and tickets that need you", keys: ["I"], run: () => openInboxByKey(false) },
    ...(profile ? [{ id: "schedules", label: "Schedules", keys: goKeys("schedules"), icon: <ClockIcon size={14} />, run: () => openSchedules() }] : []),
    ...(profile ? [{ id: "automations", label: "Automations", keys: goKeys("automations"), icon: <LoopIcon size={14} />, run: () => setRoutine("automations") }] : []),
    ...(newOn && newOn !== "team" ? [{ id: "new-routine", label: newOn === "schedules" ? "New schedule" : "New automation", keys: ["Shift", "N"], icon: <PlusIcon size={14} />, run: afterBar(addNew) }] : []),
    { id: "connections", label: "Connections", keys: goKeys("connections"), icon: <PlugIcon size={14} />, run: () => showPhoneTab("connections") },
    { id: "devices", label: "Devices", icon: <DevicesIcon size={14} />, hint: "who uses each shared device", run: () => setDevicesOpen(true) },
    { id: "browsers", label: "Browsers", icon: <GlobeIcon size={14} />, hint: "board browsers, sign in, pick each board's", run: () => setBrowsersOpen(true) },
    ...(profile ? [{ id: "snippets", label: "Snippets", icon: <AtIcon size={14} />, run: () => setSnippetsOpen(true) }] : []),
    { id: "activity", label: "Activity", icon: <ActivityIcon size={14} />, hint: "what teammates did on every board", run: () => openActivity() },
    { id: "sent-messages", label: "Sent messages", icon: <SendIcon size={14} />, hint: "what went out, and what is always OK", run: () => openActivity("sent") },
    ...(profile ? [{ id: "find-links", label: "Find links", icon: <LinkIcon size={14} />, hint: "tickets that belong together", run: () => setFindLinksOpen(true) }] : []),
    { id: "usage", label: "Usage", keys: goKeys("usage"), run: () => setUsageRequest({ at: Date.now() }) },
    ...(profile ? [{ id: "settings", label: "Board settings", keys: goKeys("settings"), icon: <SlidersIcon size={14} />, run: () => showPhoneTab("settings") }] : []),
    { id: "new-board", label: "New board", icon: <PlusIcon size={14} />, run: () => setProfileDialog("new") },
    { id: "notifications", label: "Notifications", icon: <BellIcon size={14} />, hint: "on your phone when a ticket needs you", run: () => setNotifications(true) },
    { id: "phone", label: "Phone access", icon: <DeviceIcon size={14} />, hint: "open the board from your phone", run: () => setPhoneAccess(true) },
    { id: "shortcuts", label: "Keyboard shortcuts", keys: ["?"], icon: <KeyboardIcon size={14} />, run: () => setShortcuts(true) },
    { id: "bug", label: "Report a bug", icon: <BugIcon size={14} />, run: () => setBugReport(true) },
    // Listed once something is typed: the board's filters (the chips), its tags, folding columns, and the theme.
    ...(profile && !phone ? [
      ...FILTERS.map((f) => ({ id: `filter-${f.id}`, label: `${filters.has(f.id) ? "Stop filtering" : "Filter"}: ${f.label}`, ...(f.id === "you" && boardShown ? { keys: ["V"] } : {}), searchOnly: true, run: () => toggleFilter(f.id) })),
      ...boardTagNames.map((g) => ({
        id: `tag-${g}`, label: `${tagFilter.includes(g) ? "Stop filtering by tag" : "Filter by tag"}: #${g}`, searchOnly: true,
        run: () => setTagFilter((f) => (f.includes(g) ? f.filter((x) => x !== g) : [...f, g])),
      })),
      ...(filtering ? [{ id: "filter-clear", label: "Clear search and filters", searchOnly: true, run: () => { clearSearch(); setFilters(new Set()); } }] : []),
      ...STATUS_MENU.map((c) => ({
        id: `column-${c.id}`, label: `${folded(c.id) ? "Expand" : "Collapse"} column: ${c.label}`, searchOnly: true,
        run: () => setColumnCollapsed(c.id, !folded(c.id)),
      })),
    ] : []),
    ...(["system", "light", "dark"] as ThemeChoice[]).map((v) => ({
      id: `theme-${v}`, label: `Theme: ${v === "system" ? "System" : v === "light" ? "Light" : "Dark"}`, searchOnly: true, run: () => setThemeChoice(v),
    })),
  ];

  const boardPicker = profiles?.length ? (
    <BoardPicker boards={profiles} current={slug} needYou={perBoard} routines={routineShown ? { tab: routine!, all: allBoards } : phoneTab === "chat" && !routine && !msgRoute ? { tab: null, all: true } : null}
      onPick={pickBoard} onPickAll={pickAllBoards} onNew={() => setProfileDialog("new")} onMove={saves.move} />
  ) : null;
  const inboxOpen = phoneTab === "inbox" && !msgRoute;
  const [detail, setDetail] = useState<string | null>(null);
  const phoneMenuPage = phone && !msgRoute && (routineShown || ["settings", "team", "memory", "dreaming", "connections"].includes(phoneTab));
  const phoneInbox = phone && inboxOpen && !routine;
  const active = panels.state.open;
  const total = inboxRows.total, urgentRows = inboxRows.urgent.length;
  const usageTaken = useCallback(() => setUsageRequest(null), []);
  const chatMenu = useRef<HTMLDivElement>(null);
  /** On the Chat page: its teammates, with the row under them, are on screen. */
  const [matesShown, setMatesShown] = useState(false);
  const browserButton = (
    <button type="button" className="icon-btn web-btn" data-browser-button aria-label="Browser" title="Browser: look at a web page beside the chat" aria-pressed={webOpen} onClick={() => setWebOpen((on) => !on)}><WindowIcon /></button>
  );
  /** What the Chat page keeps of the top bar: a row under its teammates. While they aren't on screen the icon column has it. */
  const chatTools: ChatTools | undefined = barless ? {
    note: pill ? <RestartNote note={pill} /> : null,
    row: <>
      <StatusPill state={usage} openRequest={usageRequest} onTaken={usageTaken} onOpenUse={openUse} meters={windowWidth < 1440 ? 1 : 2} />
      {browserButton}
      <HeaderMenu icon={<MoreIcon />} items={chatMore} footer={menuFooter} />
    </>,
  } : undefined;
  /** The same, in the icon column. Plan use has no button there: ⋯ starts with it. */
  const railMore = barless && !matesShown && <>
    <div ref={chatMenu}>
      <HeaderMenu icon={<MoreIcon size={20} />} title="" footer={menuFooter} items={[{
        label: "Plan usage", icon: <BoltIcon />, keys: goKeys("usage"), sub: usageAlert ?? undefined,
        onSelect: () => {
          // Its window has no button of its own here: Esc in it leaves the keyboard on the ⋯.
          chatMenu.current?.querySelector("button")?.focus();
          setUsageRequest({ at: Date.now() });
        },
      }, ...chatMore]} />
    </div>
    <StatusPill state={usage} openRequest={usageRequest} onTaken={usageTaken} onOpenUse={openUse} popupOnly />
  </>;
  // Keep the board-specific total in the accessible name and tip. Only Inbox gets a visible badge.
  const needMe = useMemo(() => ownBoard ? 0 : visibleTickets.filter(t => boardColumnOf(t) === "review").length, [visibleTickets, ownBoard]);
  const boardPage = !routine && !msgRoute && phoneTab === "board" && !schedulesOpen && !automationsOpen && !connections;
  const compactSearch = phone && !msgRoute && !routine && phoneSearch && phoneTab === "board";
  const [chatHeader, setChatHeader] = useState<HTMLDivElement | null>(null);
  /** One page for every board, so no key. */
  const chatShownPage = () => (
    <PhoneChatHeader.Provider value={chatHeader}>
      <ChatPage page={chatPage} phone={phone} tools={chatTools} onMates={setMatesShown} web={webOpen} onWeb={setWebOpen} onDirty={setSettingsDirty} covered={!!openId} place={chatPlace} onPlace={setChatPlace} onOpenTicket={(board, id, asked) => { openTicket(id, board, true, true); if (asked) setWriteIn(id); }}
        onOpenTeammate={(name) => openTeam(name ? { action: "open", name, settings: true } : undefined)}
        onOpenPage={(board, to) => {
          // The card can be for another board than the one the app is on.
          if (board !== slugRef.current && !switchBoard(board)) return;
          if ("loopId" in to) openAutomations(to.loopId);
          else openTeam(to);
        }} />
    </PhoneChatHeader.Provider>
  );
  const teamPage = (board: string, name: string) => (
    <TeamPage key={board} slug={board} boardName={name} onDirty={setSettingsDirty} request={teamRequest} onPlace={onTeamPlace}
      onOpenMemory={openMemory} onOpenHuddle={(id, huddleId) => openHuddle(id, huddleId, true)} onOpenTicket={(id) => openTicket(id, board, true)}
      onStartHuddle={(seed) => void startHuddle(seed)} huddles={huddles} meetingHistory={meetingHistory} />
  );
  return (
    <BotNavigation.Provider value={{
      draft: d => {
        // A suggestion picked on the Schedules page can be another board's: its ticket is made there.
        if (d.profile !== slugRef.current && !switchBoard(d.profile)) return;
        setRoutine(null); setBotDraft(d); void reloadMates(); setNewTicket(true);
      },
      connections: () => showPhoneTab("connections"),
      ticket: (id, board) => openTicket(id, board, true, true),
      schedules: id => { if (framed) return frameGo({ page: "schedules", bot: id }); setRoutineBot(id); openSchedules(); },
      chatPage,
      chat: chatPage.state?.on ? (bot) => void openMateChat(bot) : undefined,
    }}>
    <BotNames.Provider value={names}>
    <SetupNavigation.Provider value={setupVisit}>
    <SideChatContext.Provider value={sideChats}>
    <TicketLinkContext.Provider value={ticketLinks}>
    <PhoneDetail.Provider value={phoneMenuPage ? setDetail : null}>
    <PageTakesBack.Provider value={paged}>
    <KnownTags.Provider value={knownTags}>
    {/* A phone's message page draws its own header (‹ Inbox), so the board's top bar steps aside. */}
    <div ref={appRef} className={`app${phone && msgRoute ? " msg-route" : ""}${phone && phoneTab === "ask" && !msgRoute ? " ask-route" : ""}${phone && onChat ? " chat-route" : ""}`}
      style={{
        "--right-cover": `${rightCover}px`,
        "--routine-panel": `${routinePanel}px`,
        "--page-cover": `${panelOpen ? pageCover(routineShown ? routinePanel : rightCover, windowWidth) : 0}px`,
      } as CSSProperties}>
      {discard.dialog}
      {ticketDiscard.dialog}
      {goOpen && <GoTo board={slugKnown} chat={!!chatPage.state?.on} onClose={closeGo} />}
      <HintLegend letter={barless ? "K" : "B"} />
      {/* First, as it stands at the left edge. There from the first moment, so nothing moves aside for it. */}
      {!phone && !framed && (profile || chatAlone || !profiles || barless || (noBoards && !chatPage.state)) && (
        <Rail onNew={() => { if (profiles) addTicket(); }} places={[
          { id: "board", label: "Board", keys: goKeys("board"), on: boardPage, onSelect: () => showPhoneTab("board"),
            says: needMe ? `${needMe} ${needMe === 1 ? "ticket needs" : "tickets need"} you` : undefined },
          ...(chatPage.state?.on !== false ? [{ id: "chat" as const, label: "Chat", keys: goKeys("chat"), on: phoneTab === "chat" && !routine && !msgRoute, onSelect: () => openChatPage(),
            calm: true, badge: barless ? undefined : chatPage.state?.fresh, says: chatSays(chatPage.state?.fresh ?? 0) }] : []),
          { id: "inbox", label: "Inbox", keys: ["I"], on: !routine && inboxOpen && !active, onSelect: () => showPhoneTab("inbox"), badge: total, calm: !urgentRows, says: inboxSays(total, urgentRows) },
          { id: "activity", label: "Activity", on: onActivity, onSelect: () => openActivity() },
          { id: "schedules", label: "Schedules", keys: goKeys("schedules"), on: !!routine && !msgRoute, onSelect: () => openSchedules(),
            badge: scheduleFails || undefined, says: scheduleFails ? `${scheduleFails} ${scheduleFails === 1 ? "schedule" : "schedules"} had an error on the last run` : undefined },
          { id: "team", label: "Team", keys: ["T"], on: phoneTab === "team" && !routine && !msgRoute, onSelect: () => openTeam(), says: teamNews },
          { id: "memory", label: "Memory", keys: goKeys("memory"), on: phoneTab === "memory" && !routine && !msgRoute, onSelect: () => openMemory(),
            calm: true, badge: learnedNew || undefined, says: learnedNew ? lessonsText(learnedNew) : undefined },
          { id: "dreaming", label: "Dreaming", keys: goKeys("dreaming"), on: phoneTab === "dreaming" && !routine && !msgRoute, onSelect: () => openDreaming() },
        ]} settings={{ id: "settings", label: "Board settings", keys: goKeys("settings"), on: phoneTab === "settings" && !routine && !msgRoute, onSelect: () => showPhoneTab("settings") }}
        tools={barless && !matesShown ? [
          { id: "browser", label: "Browser", pressed: webOpen, onSelect: () => setWebOpen((on) => !on) },
        ] : undefined} more={railMore} />
      )}
      {!framed && <>
      <ShareBar phone={phone} open={open && slug ? { slug, id: open.id } : null} onOpen={openShared} />
      {!(open && profile) && <ShareBanner onOpen={openShared} />}
      {!barless && !(phone && onActivity) && <header className={`topbar silver-header${phoneMenuPage || phoneInbox ? " phone-page-bar" : ""}${compactSearch ? " searching" : ""}`} ref={topbarRef}>
        {phoneInbox ? <InboxHeader slug={chatAlone ? chatPage.state?.home ?? null : slug} team={chatAlone ? null : mates} status={helper.status} search={() => setCommandBar(true)}
          total={inboxState === "ready" && inboxAlerts.state === "ready" ? total : null} />
        : phoneMenuPage ? <PhonePage title={detail ?? (routine ? "Schedules" : PHONE_TAB_NAMES[phoneTab])}
            board={routine || phoneTab === "team" ? undefined : profile?.name}>
            {routine && !detail && boardPicker}
            {connections && detail && <button type="button" className="icon-btn" aria-label="Close" onClick={() => showPhoneTab("board")}><CloseIcon size={20} aria-hidden /></button>}
          </PhonePage>
        : phone ? !onChat && <><Logo />{boardPicker}</> : <>
          <span className="brand"><Logo /><span>ckanban</span></span>
          {boardPicker}
          {profile && (msgRoute || (!routine && phoneTab !== "board" && phoneTab !== "inbox" && !isPage(phoneTab))) && <><span className="muted" aria-hidden>/</span><strong>{PHONE_TAB_NAMES[msgRoute ? "inbox" : phoneTab]}</strong></>}
        </>}
        {!phoneMenuPage && !phoneInbox && <div className="spacer" />}
        <StatusPill state={usage} openRequest={usageRequest} onTaken={usageTaken} onOpenUse={openUse}
          board={!profile ? undefined : !ticketsLoaded ? null : { ...running, queued, awake }} />
        {pill && <RestartNote note={pill} />}
        {profile && !ownBoard && !msgRoute && !routine && (phoneTab === "board" && (!phone || compactSearch)) && (
            <BoardSearch inputRef={searchRef} query={query} setQuery={setQuery} tags={tagFilter} setTags={setTagFilter} known={knownTags}
              onClear={clearSearch} onLeave={() => setPhoneSearch(false)} phone={phone} />
        )}
        {compactSearch && <button className="link-btn board-search-done" onClick={() => setCommandBar(typedWords || true)}>All boards</button>}
        {compactSearch && <button className="link-btn board-search-done" onClick={() => setPhoneSearch(false)}>Done</button>}
        {phone && !phoneMenuPage && !phoneInbox && !onChat && !compactSearch && <>
          {!msgRoute && !routine && phoneTab === "board" && profile ? (
            <button ref={phoneSearchButton} className="btn ghost phone-only topbar-icon board-search-btn"
              aria-label={filtering ? "Search this board (a filter is on)" : "Search this board"}
              onClick={() => { setPhoneSearch(true); requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true })); }}>
              <SearchIcon size={20} />{filtering && <span className="topbar-dot" aria-hidden />}
            </button>
          ) : (
            <button className="btn ghost phone-only topbar-icon" aria-label="Search tickets and actions" onClick={() => setCommandBar(true)}><SearchIcon size={20} /></button>
          )}
          {profile && <button className="btn phone-only topbar-icon new-ticket-btn" aria-label="New ticket" onClick={() => setNewTicket(true)}><PlusIcon size={20} /></button>}
        </>}
        {!phone && <>
          {profile && !msgRoute && !routine && (phoneTab === "inbox" || phoneTab === "team") && (
            <button className="page-search" aria-label="Search tickets and actions" onClick={() => setCommandBar(true)}>
              <SearchIcon size={16} aria-hidden /><span>Search tickets and actions</span>
            </button>
          )}
          <PanelButtons open={active} board={!!profile} onToggle={togglePanelIcon}
            onBrowsers={() => setBrowsersOpen(true)} browsersTitle={browsersTitle} />
          <HeaderMenu icon={<MoreIcon />} items={desktopMore} footer={menuFooter} />
        </>}
      </header>}
      </>}

      {phone && !framed && onChat && <div ref={setChatHeader} />}
      {/* Below the header: the board column (banners, board) and, on computers, the side panel column. */}
      <div className={`app-row${boardDown ? " board-down" : ""}`}>
      <div className="app-col">

      {!framed && <>
      <BoardDownStrip state={downState} />
      <ClaudeSignInStrip used={!!mates && (mates.teammates.some((m) => m.runsOn.ai === "claude") || (!mates.default && !mates.needsFirst && (profile?.provider ?? "claude") === "claude"))} />
      <LowDiskBanner />
      <DiskAccessNotice />
      {share.message && <div role="status" className={boardDown ? "banner down-strip" : "banner warn"}>{share.message}</div>}
      {share.retry && <div role="alert" className="banner warn">Couldn't finish the share. <button className="btn" onClick={share.retry}>Try again</button></div>}
      <UpdateBanner version={version} restart={restart} newHidden={dismissed.has(updateKey)} onHideNew={() => dismiss(updateKey)} phone={phone} hidden={boardDown} />
      {missing && !dismissed.has(pathKey) && (
        <div className="banner info tools-banner" role="status">
          <span>
            {missing === "git" ? "Tickets change the files in your folder directly." : (
              <>
                <b>gh</b> (GitHub CLI) is optional: tickets run without it; it is only needed to open and track pull requests.
                {!phone && <>{" "}To add it: {hostKind() === "mac" ? <code>brew install gh</code> : "install it from the link"}, then <code>gh auth login</code> (<a href="https://cli.github.com" target="_blank" rel="noreferrer">cli.github.com</a>).</>}
              </>
            )}
          </span>
          <button className="icon-btn" aria-label="Dismiss" title="Don't show this again" onClick={() => dismiss(pathKey)}><CloseIcon size={12} /></button>
        </div>
      )}
      {profile && profile.pathExists === false && !dismissed.has(folderKey) && (
        <div className={`banner warn${phoneTab === "settings" && !routine && !msgRoute ? "" : " has-action"}`} role="status">
          <span>Board folder <code>{profile.path}</code> does not exist. Tickets will not be picked up.</span>
          {!(phoneTab === "settings" && !routine && !msgRoute) && <button className="btn small" onClick={() => showPhoneTab("settings")}>Choose the folder</button>}
          <button className="icon-btn" aria-label="Dismiss" title="Hide until next time" onClick={() => dismiss(folderKey)}><CloseIcon size={12} /></button>
        </div>
      )}

      {profile && !ownBoard && checkinOffer(profile, mcp, schedules) && (
        <div className="banner info has-action" role="status">
          <span>
            Want a teammate to check {checkinOffer(profile, mcp, schedules)} every work hour and tell you what needs you? Hours with nothing new leave no ticket.
          </span>
          <button className="btn small primary" onClick={async () => {
            try {
              const t = await api.checkinSetup(profile.slug);
              openTicket(t.id);
            } catch {}
          }}>Set it up</button>
          <button className="btn small ghost" onClick={() => { api.updateProfile(profile.slug, { checkinOfferDismissed: true }).catch(() => {}); }}>No thanks</button>
          <button className="icon-btn" aria-label="Dismiss" title="Don't offer again on this board"
            onClick={() => { api.updateProfile(profile.slug, { checkinOfferDismissed: true }).catch(() => {}); }}><CloseIcon size={12} /></button>
        </div>
      )}

      </>}

      {framed && !open && openId && (!profile || !ticketsLoaded || wentAway) && (
        <FramedState key={hashFor(slug, openId)} board={slug!} id={openId} state={wentAway || (profiles && !profile) ? "missing" : "loading"} onOpen={openTicket} />
      )}
      {slug && ticketsLoaded && openId && !wentAway && (!open || open.status === "done" || familyMissing(tickets, openId, whole.current)) && (
        <TicketLookup key={hashFor(slug, openId)} board={slug} id={openId} held={!!open} framed={framed ? openTicket : undefined}
          takeExtra={takeExtra} close={closeTicket} toInbox={() => withoutTicket(() => askInbox((n) => n + 1))} />
      )}

      {!framed && <>
      {helper.status && noticeShown && !msgRoute && (
        <HelperNotice status={helper.status} onSettings={() => setNotifications(true)}
          onSeen={() => void helperApi.noticeSeen().then(setHelperStatus, () => {})} />
      )}

      {/* The page's one h1 (screen readers jump by headings); columns and Now's sections are h2 under it. */}
      {!msgRoute && profile && <h1 className="sr-only">{onActivity ? "Activity" : profile.name}</h1>}
      {msgRoute ? (
        <MessagePage draft={reminderDraft} key={msgRoute.id} id={msgRoute.id} onBack={leaveMessage} onOpenTicket={openFrom} />
      ) : onActivity ? (
        <Activity key={activity.generation} list={activity} choose={kind => setActivity(new HistoryList(kind))}
          onOpenTicket={(board, id) => openTicket(id, board, true, true)} onOpenChat={bot => void openMateChat(bot)}
          onDream={date => openPage("dreaming", () => setDreamDay(date))} />
      ) : (profiles === null || (noBoards && !chatPage.state)) && chatTools ? (
        <main className="team-page chat-page" aria-label="Chat"><div className="empty"><span className="spinner" /> Loading boards…</div></main>
      ) : profiles === null ? (
        <div className="empty"><span className="spinner" /> Loading boards…</div>
      ) : connections ? (
        <ConnectionsDialog key={slug} onDirty={setSettingsDirty} state={mcp} refreshKey={autoTick}
          onClose={() => showPhoneTab("board")} board={profile}
          onRunInTerminal={profile && health?.pty !== false ? (cmd) => leavePage.current(() => {
            setPhoneTab("board");
            runInTerminal(cmd);
          }) : undefined} />
      // Keep the chat and its sheet return position mounted while the first teammate board loads.
      ) : phoneTab === "chat" && !routine && (chatAlone || (ownBoard && !profile && !ownBoards)) ? (
        <main className="team-page chat-page" aria-label={PHONE_TAB_NAMES.chat}>
          <Suspense fallback={<div className="empty"><span className="spinner" /> Loading Chat…</div>}>{chatShownPage()}</Suspense>
        </main>
      ) : ownBoard && !profile && !ownBoards ? (
        <div className="empty"><span className="spinner" /> Loading the ticket…</div>
      ) : !profile && profiles.length ? (
        <div className="empty">
          <h2>This board isn't here any more</h2>
          <p>It was deleted, or the address is wrong.</p>
          <button className="btn primary" onClick={() => setBoardSwitcher(true)}>
            Choose a board
          </button>
        </div>
      ) : chatAlone && !routine && inboxOpen ? (
        <InboxPage {...inboxProps} onSetupPush={() => setNotifications(true)} focusRequest={inboxFocus} onFocusTaken={() => setInboxFocus(0)} onLeave={() => showPhoneTab("board")} />
      ) : chatAlone && !routine && phoneTab === "team" && chatPage.state?.home ? (
        <main className="team-page" aria-label={PHONE_TAB_NAMES.team}>
          <Suspense fallback={<div className="empty"><span className="spinner" /> Loading Team…</div>}>{teamPage(chatPage.state.home, chatPage.state.homeName ?? "")}</Suspense>
        </main>
      ) : !profile ? (
        <div className="empty">
          <h2>No boards yet</h2>
          <p>A board works on one folder on your {machine()}.</p>
          <button className="btn primary" onClick={() => setProfileDialog("new")}>
            Create board
          </button>
        </div>
      ) : (
        routine ? (
          <SchedulesPage tab={routine} onTab={(tab) => (tab === "schedules" ? openSchedules() : setRoutine(tab))} onDirty={setSettingsDirty}
            all={allBoards} profile={profile} boards={profiles} tickets={tickets} scheduleTick={scheduleTick} jobTick={jobTick} loopTick={autoTick}
            link={{ jobs: jobFilter, bot: routineBot, loop: automationPick }}
            onUnlink={unlinkRoutine} onEnter={() => setOpenId(null)}
            onOpenTicket={(id, board) => openTicket(id, board, true, allBoards)} onOpenConnections={() => showPhoneTab("connections")} />
        ) : phone && phoneTab === "ask" ? null : inboxOpen ? (
          <InboxPage {...inboxProps} onSetupPush={() => setNotifications(true)} focusRequest={inboxFocus} onFocusTaken={() => setInboxFocus(0)} onLeave={() => showPhoneTab("board")} />
        ) : phoneTab === "settings" ? (
          <main className="settings-page">
            <h2 className="sr-only">Board settings</h2>
            <BoardSettingsDialog key={profile.slug} profile={profile} onDirty={setSettingsDirty}
              onClose={() => showPhoneTab("board")} onOpenTeam={() => openTeam({ action: "show", view: "defaults", board: true })}
              onSaved={(_, starterChanged) => { if (starterChanged) void reloadMates(); else loadProfiles(); }}
              onDeleted={() => { setPhoneTab("board"); setSlug(null); loadProfiles(); }} />
          </main>
        ) : isPage(phoneTab) ? (
          <main className={`team-page${phoneTab === "chat" ? " chat-page" : ""}`} aria-label={PHONE_TAB_NAMES[phoneTab]}>
            <Suspense fallback={<div className="empty"><span className="spinner" /> Loading {PHONE_TAB_NAMES[phoneTab]}…</div>}>
              {phoneTab === "team" ? (
                teamPage(profile.slug, profile.name)
              ) : phoneTab === "chat" ? (
                chatShownPage()
              ) : phoneTab === "dreaming" ? (
                // One night covers every board, so no key: it stays while a ticket of another board is open over it.
                <DreamingPage board={profile} day={dreamDay} onDay={setDreamDay} onOpenTicket={(board, id) => openTicket(id, board, true, true)} />
              ) : (
                <MemoryPage key={profile.slug} slug={profile.slug} boardName={profile.name}
                  onOpenHuddle={(id, huddleId) => openHuddle(id, huddleId, true)} onOpenTicket={(id) => openTicket(id, slug, true)} />
              )}
            </Suspense>
          </main>
        ) : ownBoard ? (
          // Behind an open ticket of a teammate's own board: that board has no page.
          <div className="empty"><p>{profile.name} has no page of its own. Its tickets are in Chat, in the Inbox and in search.</p></div>
        ) : <>
          {!phone && (activeFilters.length > 0 || !!typedWords || noneFound) && <div className="silver-results">
            {/* The tiles count the matches; the field's x takes a search off. */}
            {activeFilters.length > 0 && <>
              <span><b>{activeFilters.map((f) => f.label).join(", ")}</b></span>
              <button className="link-btn" onClick={() => { clearSearch(); setFilters(new Set()); }}>Clear all</button>
            </>}
            <ChatLine text={typedWords} paused={!!commandBar} className="silver-results-chats" none={noneFound ? { filtered: tagsWanted.length + activeFilters.length > 0 } : undefined} onOpen={() => setCommandBar(typedWords)} />
          </div>}
          {phone && <ChatLine text={typedWords} paused={!!commandBar} className="board-search-status" none={noneFound ? { filtered: tagsWanted.length + activeFilters.length > 0, clear: () => { clearSearch(); setFilters(new Set()); } } : undefined} onOpen={() => setCommandBar(typedWords)} />}
          {/* Keep feedback available when phone search is folded. */}
          <div className={doneStatus ? "board-search-status" : "sr-only"}>
            <span role="status">{doneStatus || (filtering ? matchLine(shownTickets.length + foundMore) : "")}</span>
            {lookup && result?.request === lookup && result.failed && (
              <button className="btn" aria-label="Retry Done search" onClick={() => {
                if (phone && !phoneSearch) phoneSearchButton.current?.focus();
                else searchRef.current?.focus();
                retryDone(n => n + 1);
              }}>Retry</button>
            )}
          </div>
          <Board tickets={boardTickets} ai={ticketProvider(null, profile)} usual={mates ? starter?.name ?? ticketProvider(null, profile) : undefined} loading={!ticketsLoaded} done={filtering ? { more: foundMore, loading: foundLoading, loadMore: loadMoreFound } : { more: doneUnseen + (doneWaiting?.size ?? 0), loading: doneLoading, loadMore: loadMoreDone }} filtered={filtering} onOpen={openCard} onAnswer={answerCard} onMove={move} onPin={pin} onTag={showTag} onAdd={() => setNewTicket(true)}
            onTrack={(id, on) => {
              // Bring back pressed with the keyboard: the card keeps the focus in its new place.
              const keys = focusedCardId() === id && !!document.activeElement?.matches(":focus-visible");
              void trackHere(slug!, id, on).then(() => { if (keys) refocusCard(id); });
            }} restartPending={restart.pending}
            collapsed={collapsed} temporary={temporary} setTemporary={setTemporary} onCollapse={setColumnCollapsed}
            slug={slug ?? undefined} jobs={jobs ?? undefined} onOpenJobs={openSchedules} via={searchVia}
            filter={filtering ? { hasWords: !!typedWords, incomplete: !!doneStatus, lead, key: JSON.stringify([slug, q, tagKey, [...filters]]), all: visibleTickets, doneMore: doneUnseen, clear: () => { clearSearch(); setFilters(new Set()); } } : undefined}
            suggested={filtering ? 0 : suggestions.value?.items.length}
            backlogTop={!filtering ? <>
              {boardIsNew(profile.createdAt) && (
              <SetupChecklist key={profile.slug} slug={profile.slug} teammate={mates ? !mates.needsFirst : null} onTeammate={openSetup} ranTicket={doneUnseen > 0 || tickets.some((t) => t.status === "review" || t.status === "done")}
                onNewTicket={() => setNewTicket(true)} onAlerts={() => setNotifications("push")} onPhone={() => setPhoneAccess(true)} />
              )}
              {suggestions.value && <SuggestedWork slug={profile.slug} value={suggestions.value} onChange={suggestions.put} onReload={() => void suggestions.load()} />}
            </> : undefined} />
          <ShipMoment board={slug} tickets={tickets} />
        </>
      )}
      </>}
      {/* Keep the routine mounted behind phone chat so Back restores its selection and scroll. */}
      {phone && phoneTab === "ask" && !msgRoute && profile && (
        !phoneAi || !availableChats?.some(a => a.id === phoneAi) ? (
          <button className="btn" onClick={() => setChooseChat(true)}>Choose a teammate</button>
        ) : (
          <QuickChatPane key={`${profile.slug}:${phoneAi}`} profile={profile} phone
            backLabel={routineBackLabel ?? (cameFrom.current?.over ? "Back" : cameFrom.current && cameFrom.current.tab !== "board" ? `Back to ${PHONE_TAB_NAMES[cameFrom.current.tab]}` : undefined)}
            onOpenTicket={(id) => openTicket(id)} onBack={() => routine ? setPhoneTab("board") : history.back()}
            ai={phoneAi} ais={floatingAis.ais} onSwitchAi={pickAskAi} onChoose={() => setAiChooser(true)} />
        )
      )}
      {phone && (profile || chatAlone) && !framed && (
        <PhoneNav tab={msgRoute || routine ? null : phoneTab} urgent={urgentRows} inbox={total} onTab={t => t === "activity" ? openActivity() : showPhoneTab(t)}
          onMenu={() => setMenuOpen(true)} menuNews={menuTabSays(mcpAttention, scheduleFails, usageAlert, learnedNew, quickReply, teamNews)}
          chat={chatPage.state?.on ? chatPage.state.fresh : undefined} />
      )}
      {phone && menuOpen && <PhoneMenu items={menuItems} footer={menuFooter} onClose={() => setMenuOpen(false)}
        usage={<UsageBox state={usage} onOpenUse={(to) => { setMenuOpen(false); openUse(to); }} board={!profile ? undefined : !ticketsLoaded ? null : { ...running, queued, awake }} />} />}
      {phoneAccess && (
        <PhoneAccessDialog start={phoneAccess === "cloudflare" ? "cloudflare" : undefined} onClose={() => setPhoneAccess(false)}
          onOpenTicket={openFromDialog(() => setPhoneAccess(false))} />
      )}
      {devicesOpen && (
        <DevicesDialog board={profile?.slug ?? null} onClose={() => setDevicesOpen(false)}
          onOpenTicket={openFromDialog(() => setDevicesOpen(false))} />
      )}
      {notifications && <NotificationsDialog profile={profile?.slug ?? null} start={notifications === "push" ? "push" : undefined} onClose={() => setNotifications(false)}
        onOpenTeam={profile ? (name) => { setNotifications(false); openTeam({ action: "open", name }); } : undefined} />}
      {recap && <RecapDialog shown={recap} onClose={closeRecap} onRefresh={refreshRecap} onOpen={(r) => {
        // Always return one step, even across boards or when the recap appeared over another ticket.
        const previous = location.href;
        history.pushState({ ckRecap: true, ckLayers: keptLayers(history.state) }, "", hashFor(r.profile, r.id));
        hashMoved(previous);
        // As Check on the board and in the Inbox: to the message's card.
        if (r.group === "needs" && needsAction(r) === CHECK) setWriteIn(r.id);
      }} />}

      {phone && profile && phonePanel && (
        <Suspense fallback={null}>
          <PhonePanels key={phonePanel} {...panelProps(profile)} shown={phonePanel} onShow={setPhonePanel} />
        </Suspense>
      )}
      {!framed && <PushPrompt profile={slug} onAsking={setAsksAlerts} notice={noticeShown && !msgRoute}
        page={openId || beside || webOpen ? null : barless && matesShown ? "chat" : boardPage && !panelOpen ? "board" : null} />}
      </div>
      {profile && !phone && panelSeen === profile.slug && (
        <Suspense fallback={null}>
          <SidePanels key={profile.slug} {...panelProps(profile)} windowWidth={windowWidth} ticketWidth={shownTicketWidth} top={topbarBottom} />
        </Suspense>
      )}
      {profile && !framed && !phone && phoneTab !== "chat" && (
        <FloatingChats profile={profile} ais={floatingAis.ais} open={aiOpen} fresh={replyDots.fresh} thinking={replyDots.thinking} chooser={aiChooser} switchRequest={aiSwitchRequest} rightCover={rightCover}
          ticketId={open?.id ?? null} onOpen={(id) => {
            if (id) openAiChat(id);
            else setAiOpen(null);
          }} onChooser={setAiChooser} onSave={floatingAis.save} onOpenTicket={(id) => openTicket(id)} />
      )}
      {chooseChat && <Modal title="Chat with" onClose={() => setChooseChat(false)}>
        {availableChats?.map(a => (
          <button key={a.id} className="menu-item ai-menu-row" onClick={() => { setChooseChat(false); openAiChat(a.id); }}>
            <ChatFace ai={a} size={32} />
            {replyDots.fresh.has(a.id) && <span className="pn-dot" role="img" aria-label="New reply" />}
            <span className="ai-row-text"><b>{a.name}</b><small>{cantLine(a) || names(a.teammate ?? a.id)}</small></span>
          </button>
        ))}
        {!availableChats && <p role="status">Loading teammates…</p>}
        {availableChats?.length === 0 && <button className="btn" onClick={() => {
          setChooseChat(false);
          if (mates?.needsFirst) openSetup();
          else setAddMate(true);
        }}>Add teammate</button>}
      </Modal>}
      {phone && aiChooser && floatingAis.ais && (
        <FloatChooser ais={floatingAis.ais} phone onSave={floatingAis.save} onClose={() => setAiChooser(false)} />
      )}
      </div>

      {shortcuts && <ShortcutsDialog chat={!!chatPage.state?.on} barless={barless} onClose={() => setShortcuts(false)} />}
      {bugReport && <BugReportDialog onClose={() => setBugReport(false)} />}
      {boardSwitcher && profiles && (
        <BoardSwitcher profiles={profiles} current={slug} needYou={perBoard} onClose={() => setBoardSwitcher(false)}
          onPick={(s) => { setBoardSwitcher(false); pickBoard(s); }}
          onMove={saves.move} />
      )}
      {commandBar && (
        <CommandBar profiles={profiles ?? []} current={profile?.slug ?? null} tickets={tickets} inbox={inbox} snoozed={snoozed} needYou={perBoard} actions={commandActions}
          initial={typeof commandBar === "string" ? commandBar : ""}
          onClose={() => setCommandBar(false)} onSwitchBoard={pickBoard}
          onOpenTicket={(board, id, task) => {
            if (!onChat && board !== slug && !switchBoard(board)) return;
            if (task) requestChatJump({ board, ticket: task, openIn: id, uuid: null, query: "" });
            onChat ? openOnChatPage(id, board, !!task) : openTicket(id, board);
          }}
          onOpenChat={(hit, query) => {
            const openIn = hit.openIn ?? hit.ticketId;
            if (!onChat && hit.board !== slug && !switchBoard(hit.board)) return;
            requestChatJump({ board: hit.board, ticket: hit.ticketId, openIn, uuid: hit.uuid, query });
            onChat ? openOnChatPage(openIn, hit.board, true) : openTicket(openIn, hit.board);
          }} />
      )}
      {snippetsOpen && profile && <SnippetsDialog profile={profile} onClose={() => setSnippetsOpen(false)} />}
      {/* After Schedules: the schedule form's "Browsers" link opens this on top of the form, which stays open below. */}
      {browsersOpen && (
        <BrowsersDialog onClose={() => setBrowsersOpen(false)}
          onOpenTicket={openFromDialog(() => setBrowsersOpen(false))} />
      )}
      {phone && webOpen && <ChatBrowser onClose={() => setWebOpen(false)} />}
      <InAppHost />
      {parkAsk && (() => {
        const t = tickets.find((x) => x.id === parkAsk.id);
        if (!t) return null;
        return (
          <ConfirmDialog title={parkTitle(t, parkAsk.status)} confirmLabel={parkAsk.status === "done" ? "Move to Done" : "Move to Backlog"} tone="primary"
            onCancel={() => setParkAsk(null)}
            onConfirm={() => { const a = parkAsk; setParkAsk(null); void move(a.id, a.status, a.order, true, true, undefined, a.saw); }}>
            <p>{parkText(t)}</p>
          </ConfirmDialog>
        );
      })()}
      {moveAsk && (() => {
        const t = tickets.find((x) => x.id === moveAsk);
        if (!t) return null;
        return (
          <ColumnPicker ticket={t} onClose={() => setMoveAsk(null)}
            onPick={(status) => {
              setMoveAsk(null);
              void move(t.id, status);
              // The card has the keyboard again in its new column (unless a confirm asks first).
              if (!parkNeedsConfirm(t, status)) refocusCard(t.id);
            }} />
        );
      })()}
      {deleteAsk && profile && (() => {
        const t = tickets.find((x) => x.id === deleteAsk);
        if (!t) return null;
        return (
          <DeleteTicketDialog slug={profile.slug} ticket={t} onCancel={() => setDeleteAsk(null)}
            onDeleted={() => { setTickets((ts) => ts.filter((x) => x.id !== t.id)); setDeleteAsk(null); }} />
        );
      })()}
      {findLinksOpen && profile && <FindLinksDialog slug={profile.slug} tickets={tickets} onClose={() => setFindLinksOpen(false)} />}
      {open && profile && <TicketDrawer key={profile.slug + "/" + open.id} profile={profile} fromChat={phone && onChat} ticket={open} tickets={tickets} familyHere={familyHere(tickets, open.id, whole.current)} onOpenTicket={openTicket} onOpenShared={openShared} onClose={closeTicket} moveTo={moveTo}
        nested={nested} backLabel={nested ? "Back to the ticket before" : history.state?.ckTicketFrom === "inbox" ? "Back to Inbox" : history.state?.ckTicketFrom === "message" ? "Back to message" : routineBackLabel}
        jobs={jobs} onOpenJobs={openSchedules}
        onWrite={writeIn === open.id ? () => setWriteIn(null) : undefined}
        nav={framed ? undefined : { prev: prevId, next: nextId, go: stepTicket, afterDone }} slideIn={!stepped.current && !framed}
        onDirty={onTicketDirty} onWidth={setTicketWidth} top={panelOpen ? topbarBottom : undefined}
        tabRequest={huddleTab?.id === open.id ? { tab: "huddle", n: huddleTab.n, huddleId: huddleTab.huddleId } : null}
        huddleSeed={huddleSeed?.id === open.id ? { seed: huddleSeed.seed, n: huddleSeed.n } : null}
        aside={sideChat?.slug === profile.slug && sideChat.ticketId === open.id ? {
          chat: <QuickChatPane key={sideChat.chat.id} side={sideChat.chat} profile={profile} phone={phone} ai={sideChat.chat.face} ais={floatingAis.ais}
            onBack={() => setSideChat(null)} onOpenTicket={(id) => openTicket(id)} onSwitchAi={() => {}} onChoose={() => {}} />,
          close: () => setSideChat(null),
        } : null}
        onOpenTeam={openTeam} onPin={(on) => pin(open.id, on)} onTrack={(on) => void trackHere(profile.slug, open.id, on)}
        onMove={(status, saw) => void move(open.id, status, undefined, true, true, undefined, saw)} />}
      {profileDialog === "new" && (
        <ProfileDialog
          onClose={() => setProfileDialog(null)}
          onSaved={(p) => {
            if (profiles?.length === 0) setPhoneTab("board");
            setProfileDialog(null);
            loadProfiles().then(() => setSlug(p.slug));
          }}
        />
      )}
      {share.picker && <SharePicker picker={share.picker} />}
      {share.ask && (
        <ConfirmDialog title="You have an unsaved ticket" tone="primary" confirmLabel="Add to my ticket" cancelLabel="Keep only mine" onConfirm={share.ask.add} onCancel={share.ask.keep}
          onDismiss={share.ask.dismiss} cancelDisabled={!answerReady || share.ask.busy} confirmDisabled={!answerReady || share.ask.busy}>
          <p>{share.ask.title ? <>“{share.ask.title}” isn’t saved yet.</> : "It isn’t saved yet."} Add what you shared to it, or leave the shared things out.</p>
        </ConfirmDialog>
      )}
      {newTicket && !resumeShare && profile && (
        <NewTicketDialog reopened={!share.form && unsent.found?.unsent.profile === profile.slug ? unsent.found : undefined} initial={share.form ?? (botDraft?.profile === profile.slug ? botDraft : undefined)} shared={share.form?.shared} key={"new-ticket:" + profile.slug}
          slug={profile.slug}
          profile={profile}
          boards={profiles ?? []}
          onBoard={(to, form) => {
            const name = profiles?.find((p) => p.slug === to)?.name;
            // The form would take the place of the words kept there.
            if (keptDraft(to)) return toast(`${name ?? to} has an unsaved ticket. This one stays here: save it for later, then move it.`, { tone: "error" });
            if (!name || !switchBoard(to)) return toast(`Couldn't switch to ${name ?? to}. This ticket is still on ${profile.name}.`, { tone: "error" });
            share.carry(form);
          }}
          mates={mates}
          onAddMate={() => setAddMate(true)}
          onSetup={openSetup}
          onPutAway={() => { share.putAway(); unsent.done(); setNewTicket(false); }}
          onClose={() => { share.done(); unsent.done(); setNewTicket(false); }}
          onOpenTicket={openTicket}
          onCreate={async (input, signal, { requestId, changed }) => {
            const t = await api.createTicket(profile.slug, { ...input, requestId }, signal);
            if (signal.aborted || slugRef.current !== profile.slug) return;
            if (!t?.id) throw new Error("Missing ticket confirmation.");
            setTickets((ts) => (ts.some((x) => x.id === t.id) ? ts : [...ts, t]));
            if (t.sentBefore && changed) throw new AlreadyMade(t.id);
            share.done();
            unsent.done();
            setNewTicket(false);
            // Planning starts the interview immediately: open the ticket so the questions are in view.
            if (t.status === "planning") openTicket(t.id);
          }}
        />
      )}
      {setup && setup.slug === slug && (
        <FirstTeammate slug={setup.slug} step={setup.step} onMade={() => void reloadMates()}
          onStarted={(t) => setTickets((ts) => (ts.some((x) => x.id === t.id) ? ts : [...ts, t]))}
          onClose={(completed) => { if (!completed && mates?.needsFirst) skipSetup(setup.slug); setSetup(null); }} />
      )}
      {addMate && slug && (mates?.coreRevision != null
        ? <BotEditor key={slug} slug={slug} ais={null} onClose={() => setAddMate(false)} saved={() => { setAddMate(false); void reloadMates(); }} />
        : <AddTeammate slug={slug} onClose={() => setAddMate(false)} onJoined={() => void reloadMates()} />)}
      <ShareWindows onOpen={openShared} onSetup={() => setPhoneAccess("cloudflare")} />
      <ParallelConfirm />
      <AvatarEditorHost slug={slug} />
      <Toaster page={routine || phoneTab} />
    </div>
    </KnownTags.Provider>
    </PageTakesBack.Provider>
    </PhoneDetail.Provider>
    </TicketLinkContext.Provider>
    </SideChatContext.Provider>
    </SetupNavigation.Provider>
    </BotNames.Provider>
    </BotNavigation.Provider>
  );
}

/** What a screen reader hears when a search settles; the tiles show it as their counts. */
const matchLine = (n: number) => `${n} ${n === 1 ? "ticket matches" : "tickets match"}`;

// A linked Done ticket and its family may be outside the loaded pages, and so may the finished
// brothers of an open task left over in a finished feature (familyMissing). Keep one request
// per opening, including when its own result turns an absent card into Done.
function TicketLookup({ board, id, held, framed, takeExtra, close, toInbox }: {
  board: string;
  id: string;
  held: boolean;
  /** Beside the chat (ticketFrame.ts): it says so in the ticket's place, and opens a ticket there. */
  framed?: (id: string, board: string) => void;
  takeExtra: ReturnType<typeof useBoardData>["takeExtra"];
  close: () => void;
  toInbox: () => void;
}) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<"loading" | "missing" | "error" | "found">("loading");
  useEffect(() => {
    let current = true;
    api.ticketsByIds(board, [id]).then(page => {
      if (!current) return;
      if (!page.tickets.some(ticket => ticket.id === id)) return setResult("missing");
      takeExtra(board, page, true);
      setResult("found");
    }).catch(() => { if (current) setResult("error"); });
    return () => { current = false; };
  }, [board, id, attempt, takeExtra]);

  if (held || result === "found") return null;
  if (framed) return <FramedState board={board} id={id} state={result} onRetry={() => { setResult("loading"); retry(n => n + 1); }} onOpen={framed} />;
  const from = history.state?.ckTicketFrom;
  const alert = history.state?.ckAlertLink;
  const leave = () => {
    if (from) history.back();
    else if (alert) toInbox();
    else close();
  };
  return (
    <div className="banner info update-banner has-action">
      <span role="status">{result === "loading" ? "Looking for this ticket…"
        : result === "error" ? "Couldn’t load this ticket." : "We couldn’t find this ticket on this board."}</span>
      {result === "error" && <button className="btn primary" onClick={() => { setResult("loading"); retry(n => n + 1); }}>Try again</button>}
      <button className="btn" onClick={leave}>
        {from === "inbox" ? "Back to Inbox" : from === "message" ? "Back to message" : alert ? "Open Inbox" : "Back to board"}
      </button>
    </div>
  );
}
