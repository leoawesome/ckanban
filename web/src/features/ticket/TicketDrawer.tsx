import type { BadgeReader } from "../schedules/jobBadges";
import { DeletedMark } from "../../components/DeletedMark";
import { authorName, useOwnerName } from "../../hooks/botNames";
import { useDraftSave } from "../../hooks/useDraftSave";
import { LiveTabCard } from "./LiveTabCard";
import { ShareBanner } from "../share/ShareBanner";
import { ShareButton } from "../share/ShareButton";
import { useKeyboardFit } from "../../lib/sheet";
import { hashIsTicket, readTabLink } from "./tabLink";
import { useChatJump } from "../chatsearch/chatJump";
import { useCardAsk } from "../chat/sendCards";
import { READ_TAKEN } from "../helper/helper";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { setCoveredFrom } from "../board/cardMotion";
import { parkNeedsConfirm, parkText, parkTitle, runningTools, stopTitle } from "../family/familyActions";
import { api, COLUMNS, NotStarted, safeHref, startWorkTarget, type ClaudeSession, type Profile, type Status, type Ticket } from "../../lib/api";
import { boardColumnOf, columnHint, leavesTracking, menuPick, placeLabel, restsAtLimit, STATUS_MENU } from "../board/columns";
import { StatusPill } from "../../components/StatusPill";
import { isUnderway, sawNeedMe, sendStatus, useUnderway, type Saw, type Underway } from "./startOnce";
import { afterBackSteps, useBackEntry } from "../../app/backEntry";
import { PANEL_LEAVE_MS, reducedMotion } from "../../lib/motion";
import { Elapsed, finishBadge, huddleBadge, outcomeBadge, quietActivity, useFinishMark } from "../board/Card";
import { cardNote, featureBusy, waitsForHuddle } from "../board/cardState";
import { useNow } from "../../hooks/useNow";
import { usePanelError } from "./usePanelError";
import { clickAfterDone, doneClick } from "../../hooks/useSafeClear";
import { TicketJobChip } from "../schedules/Jobs";
import { limitLabel } from "../usage/limitText";
import { planLive } from "../board/runPlan";
import { Steps, TicketDesk, type DeskPanel, type ChatNeed } from "./TicketDesk";
import { StallActions, stallWait } from "../../components/StallActions";
import { branchTicket } from "../../lib/branch";
import { Changes } from "../files/Changes";
import { AiNote, Chat } from "../chat/Chat";
import type { CardActions } from "../chat/useChatForms";
import { useStop } from "../chat/useStop";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { DeleteTicketDialog } from "./DeleteTicketDialog";
import { DescriptionEditor, useDescriptionCommands } from "./DescriptionEditor";
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, ExternalIcon, LinkIcon, MaximizeIcon, PinIcon, RestoreIcon, SparkIcon } from "../../components/icons";
import { useImagePaste } from "../../lib/imagePaste";
import { isTouch } from "../../lib/enterSends";
import { useFocusTrap, useLayer } from "../../lib/layers";
import { ticketBeside } from "../chat/sideChatLayout";
import { escLeavesField, isStopKey, nextStep, stepTab, type DrawerTab } from "../../app/keynav";
import { afterBar, provideTicketActions } from "../board/ticketActions";
import type { CommandAction } from "../../app/CommandBar";
import { attentionGoal, opensTasks, REPLY, runFailed } from "../board/attentionGoal";
import { KeyHint } from "../../components/KeyHint";
import { MOD } from "../../app/Shortcuts";
import { PlanFinished, planDone } from "../family/PlanPanel";
import { FamilyTab } from "../family/FamilyTab";
import { dependencies, familyOf, featureRows, runsTasks, taskTally, tasksUnder } from "../family/family";
import { Outputs } from "../files/Outputs";
import { PrBox } from "./PrBox";
import { FixChecksBanner } from "./FixChecks";
import { PrList } from "./PrList";
import { MoveBoardDialog, type MoveTo } from "./MoveBoardDialog";
import { phoneStatus, restText, tasksUnderWay, turnReason, turnStep } from "./phoneStatus";
import { DeskName, UNNAMED } from "./DeskName";
import { DeskFace, EmptySeat } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { deskView, deskWho } from "./deskView";
import { useBotName } from "../avatar/AvatarFace";
import { ChatTeammate } from "../chat/ConvTurn";
import { useProvider } from "../../hooks/useProviders";
import { useDeskRun } from "./useDeskRun";
import { TicketMenu } from "./TicketMenu";
import { UsedVersion } from "./ModelWarning";
import { UsagePanel, usageChipText, usageChipTitle, usagePlanOf } from "../usage/UsagePanel";
import { planOf, planPct } from "../../lib/plan";
import { Markdown } from "../chat/Transcript";
import { NeedsField } from "../helper/Needs";
import { TagEditor } from "../board/Tags";
import { useTicketSettings, useRunChoices } from "./RunSettings";
import { KnownTags } from "../board/knownTags";
import { useMeetingResult } from "../huddle/meetingPeople";
import { useHuddle, members } from "../huddle/huddle";
import { HuddlePanel } from "../huddle/HuddlePanel";
import type { HuddleSeed, TeamRequest } from "../team/Team";
import { usePhone } from "../../hooks/usePhone";
import { TicketViews } from "./TicketViews";
import { FollowUpChip } from "./FollowUpChip";
import { SameFilesChip } from "../board/SameFilesChip";
import { BigChangeChip } from "../board/BigChangeChip";
import { bigChangeOf } from "../board/bigChange";
import { sameFilesOthers } from "../board/sameFiles";
import { PartOfField } from "../family/FamilyPanel";
import { taskStart, TASK_START_HINT } from "./taskStart";
import { FileLinksProvider, type OpenFile } from "../files/FileViewer";
import { TicketWorkDetails } from "./TicketWorkDetails";
import { TicketSheet, TicketExtras } from "./TicketSheet";
import { WaitBanner, useGoalOnScreen, WhereWeAre, OldChatNote } from "./DrawerParts";
import { besideChat, frameBack, frameEscape, frameFull, inTicketFrame, useFrameHead } from "../../app/ticketFrame";
import { useWindowWidth } from "../../hooks/usePanels";
import { asideFits, LINK_CHIPS, windowRoom, besideRoom, CHANGES_WIDTH, CHAT_ROOM, clampWidth, useSidebarWidth, usePanelWidth } from "./drawerLayout";
import { namedStep } from "./toolTickets";
import { useGoTo } from "./useGoTo";
import { namedCard } from "../board/needMe";
import { useDrawerSync } from "./useDrawerSync";
import { usePanelKeys } from "./usePanelKeys";
import { SignInPauseBanner } from "../browsers/SignInPause";
import { useDrawerTabs } from "./useDrawerTabs";
import { timeAgo } from "../../lib/time";

/** Ticket view: details on the left, the chat with Claude filling the right side. */
export function TicketDrawer({ profile, ticket, tickets, familyHere = true, onOpenTicket, onClose: closeNow, backLabel, nested = false, nav, slideIn = true, beside = null, aside = null, tabRequest, huddleSeed, onOpenTeam, jobs, onOpenJobs, moveTo, onPin, onTrack, onMove, onWidth, onDirty, top, onWrite, onOpenShared, fromChat = false }: {
  profile: Profile;
  ticket: Ticket;
  /** A phone: it was opened from the Chat page and closes back to it. */
  fromChat?: boolean;
  /** The board's tickets, for the planner/child links. */
  tickets: Ticket[];
  /** Its whole family is in `tickets`; false: some may still be loading. */
  familyHere?: boolean;
  onOpenTicket: (id: string) => void;
  /** Opens a shared ticket of any board (the banner about someone who waits there). */
  onOpenShared: (board: string, id: string) => void;
  onClose: () => void;
  backLabel?: string;
  /** In the frame beside the chat: it was opened from another ticket, and ‹ leads back to that. */
  nested?: boolean;
  /** The other boards, and the move of this ticket to one (true when it moved): "Move to board" in the ticket menu. */
  moveTo?: MoveTo;
  /** The previous/next visible ticket in board order (null at the ends or when this one isn't on the board view). */
  /** afterDone: the ticket to open once this one is marked Done (the next card of its current column), null to close. */
  nav?: { prev: string | null; next: string | null; go: (id: string, fresh?: boolean) => void; afterDone?: (id: string) => string | null };
  /** Slide in when opened; off when stepping from the neighbouring ticket. */
  slideIn?: boolean;
  /** The side panel column is open: the panel sits between the board and the column (right: the column's width, top: below the header). */
  /** Told the panel's width as it changes, and 0 when it closes (computers: the floating panel sits left of it). */
  onWidth?: (width: number) => void;
  /** Whether the description has unsaved edits. */
  onDirty?: (dirty: boolean, drop?: () => void, file?: boolean) => void;
  /** Starts this far down (computers, while the floating panel shows): the top bar and its panel icons stay usable. */
  top?: number;
  beside?: { right: number; top: number } | null;
  /** The side question that is open: in place of the details, or over the chat where there is no room beside it. */
  aside?: { chat: ReactNode; close: () => void } | null;
  /** Opened with its button on the board or in the Inbox: the chat puts the cursor in its message box if it can, or goes to
   *  the message or box that waits; Open plan opens the Tasks tab. Called once that is dealt with. */
  onWrite?: () => void;
  /** Show this tab (e.g. a card's huddle badge); `n` changes for each new request. */
  tabRequest?: { tab: "huddle"; n: number; huddleId?: string } | null;
  /** The Team page's Start huddle: fill this roster in on the Huddle tab; `n` changes for each new request. */
  huddleSeed?: { seed: HuddleSeed; n: number } | null;
  /** Open the Team page on a teammate or a proposal to edit (teammate cards). */
  onOpenTeam?: (r: TeamRequest) => void;
  /** The board's one-time scheduled jobs: this ticket's chip. */
  jobs?: BadgeReader;
  /** The chip was clicked: open Schedules → Upcoming for this ticket. */
  onOpenJobs?: (ticketId: string) => void;
  /** Turn Tracking only on or off (with the message and Undo). */
  onTrack: (on: boolean) => void;
  /** The board's own move, with its message and Undo: into Done, or out of the Tracking row in the same save. */
  /** saw: what the page showed when Mark done was pressed (startOnce.ts), before its question. */
  onMove: (status: Status, saw?: Saw) => void;
  /** 📌 Pin (true) or unpin this ticket (with the board's Undo note). */
  onPin?: (on: boolean) => void;
}) {
  // The ticket's AI: another one than Claude hides the Claude-only parts (left out, not greyed). Its name stands in for
  // Claude's in the panel's words (Stop, notes), and its face in the finish mark.
  const ai = useProvider(ticket, profile);
  const aiName = useBotName(ai.id);
  /** Who the panel's words name: whoever sits at the desk. */
  const names = useOwnerName(), ownerId = deskWho(ticket, ai.id), unnamed = !!names.waiting?.(ownerId);
  const sits = names(ownerId), claude = sits && !unnamed ? authorName(names, ownerId) : "The teammate";
  const otherAi = ai.id === "claude" ? null : aiName;
  const settings = useTicketSettings(profile, ticket);
  // Errors from actions in this ticket show here, next to what failed, not in the page's top strip.
  const [panelError, setPanelError] = usePanelError();
  const onError = (msg: string) => setPanelError(msg);
  // Once the ticket starts, "Still in Planning" and the like are over. At no other change: a run that ends by itself
  // would take away an error he hasn't read.
  const statusWas = useRef(ticket.status);
  useEffect(() => {
    const was = statusWas.current;
    statusWas.current = ticket.status;
    if ((was === "backlog" || was === "planning") && (ticket.status === "ready" || ticket.status === "in_progress")) setPanelError(null);
  }, [ticket.status]);
  const slug = profile.slug;
  const children = tickets.filter((t) => t.parentId === ticket.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const branchedFrom = ticket.branchedFrom ? tickets.find((t) => t.id === ticket.branchedFrom) : undefined;
  const branches = tickets.filter((t) => t.branchedFrom === ticket.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  // Follow-up work asked for in this ticket's chat (steps are hidden: they open in their main ticket's Tasks tab).
  const followUps = tickets.filter((t) => t.madeFrom === ticket.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const siblings = ticket.parentId ? tickets.filter((t) => t.parentId === ticket.parentId && t.id !== ticket.id) : [];
  const deps = dependencies(ticket, siblings);
  const [title, setTitle] = useState(ticket.title);
  const titleNow = useRef(title);
  titleNow.current = title;
  /** The title the board last put in the box. Other words there are the user's own: only those are saved, and no newer title replaces them. */
  const shownTitle = useRef(ticket.title);
  const showTitle = (t: string) => { shownTitle.current = t; setTitle(t); };
  // Whether the chat draws its green "Your turn" bar now (phones): the header then leaves out the reason it repeats.
  const [body, setBody] = useState(ticket.body);
  const [editing, setEditing] = useState(false);
  const images = useImagePaste(setBody);
  const descCommands = useDescriptionCommands(slug, ticket.id);
  const bodyInput = useRef<HTMLTextAreaElement>(null);
  const description = useDraftSave(bodyInput, "Check the ticket before trying again.");
  // Body the current edit started from; the server rejects the save if the file changed meanwhile.
  const [baseBody, setBaseBody] = useState(ticket.body);
  const phone = usePhone();
  // Limits stay in dollars underneath; shown as plan % with the dollars beside them.
  // A link may name the tab (and the Outputs file) to open on: #/<board>/<ticket>?tab=outputs&file=… (tabLink.ts).
  const [linked0] = useState(() => (hashIsTicket(location.hash, ticket.id) ? readTabLink(location.hash) : { tab: null, file: null }));
  const [tabPick, setTab] = useState<DrawerTab>(tabRequest?.tab ?? (linked0.tab as DrawerTab | null) ?? (onWrite && opensTasks(ticket.attention) ? "family" : "chat"));
  // The huddle round picked in the Huddle tab (null: the default one); kept while the drawer stays on this ticket.
  const [huddlePick, setHuddlePick] = useState<string | null>(tabRequest?.huddleId ?? null);
  useEffect(() => {
    if (!tabRequest) return;
    setTab(tabRequest.tab);
    // A card badge or Start huddle shows the current round; a dock row its own.
    setHuddlePick(tabRequest.huddleId ?? null);
  }, [tabRequest?.n]);
  // A ⌘K chat search hit in this ticket's chat (or one of its tasks'): the Chat tab, where the chat takes the jump.
  const jump = useChatJump();
  useEffect(() => {
    if (jump && jump.board === slug && jump.openIn === ticket.id) setTab("chat");
  }, [jump?.n, ticket.id]);
  // An alert about a message to send: the Chat tab, where the message's card takes it (SendCard.tsx).
  const cardAsk = useCardAsk();
  useEffect(() => {
    if (cardAsk && cardAsk.board === slug && cardAsk.ticket === ticket.id) setTab("chat");
  }, [cardAsk, ticket.id]);
  // Opening the ticket tells a follow-up's Claude the user looked (the server writes it at most every 5 minutes) and
  // stops its helper reminders. Sent again whenever the drawer shows it anew: it starts waiting on the user while open
  // (after a short wait, so the board has its wait on record), or the user comes back to the board's window.
  // The re-send when it starts waiting (and its 3 s timer) is the page's own, marked auto: it doesn't count as
  // reading an urgent alert the board just sent; opening the ticket, a click on an alert or coming back to the window do.
  const waitingSince = ticket.attention?.since ?? null;
  const shownId = useRef<string | null>(null);
  useEffect(() => {
    const seen = (auto = false) => {
      if (document.visibilityState === "visible") api.markSeen(slug, ticket.id, auto).catch(() => {});
    };
    const key = `${slug}/${ticket.id}`;
    seen(shownId.current === key);
    shownId.current = key;
    const later = waitingSince ? setTimeout(() => seen(true), 3000) : null;
    // Open on a toast or an Alerts card for the ticket already showing: nothing above changes, so say seen again.
    const onRead = (e: Event) => {
      if (hashIsTicket(String((e as CustomEvent).detail), ticket.id)) seen();
    };
    const back = () => seen();
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    window.addEventListener(READ_TAKEN, onRead);
    return () => {
      if (later) clearTimeout(later);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener(READ_TAKEN, onRead);
    };
  }, [slug, ticket.id, waitingSince]);
  const huddleState = useHuddle(slug, ticket.id, huddlePick);
  const familySize = useMemo(() => familyOf(tickets, ticket.id).length, [tickets, ticket.id]);
  // The badge counts tasks like the status's "N of M done" and the Tasks list head (taskTally over the feature's rows).
  const featRows = useMemo(() => featureRows(tickets, ticket.id), [tickets, ticket.id]);
  // What its plan runs: the tasks under it, counted by the same rule (a nested group's own row isn't a task). A main
  // ticket's are its feature's tasks, a group's the ones inside it; the badge then says the plan's numbers.
  const ownTasks = useMemo(() => (runsTasks(ticket) ? tasksUnder(featRows, ticket.id) : []), [featRows, ticket]);
  const plan = useMemo(() => planDone(ownTasks), [ownTasks]);
  const tally = useMemo(() => (runsTasks(ticket) ? plan : taskTally(featRows)), [ticket, plan, featRows]);
  const latest = huddleState.latest;
  const huddle = latest?.hostTicket === ticket.id ? latest : null;
  const meetingResult = useMeetingResult(slug, huddle);
  // What the open chat waits for, as it tells the desk's bar; and the desk's own "ask someone" for the message box.
  const [need, setNeed] = useState<ChatNeed | null>(null);
  const [askRequest, setAskRequest] = useState<{ handle: string; n: number } | null>(null);
  // "Change who does what" in Call a meeting: the Huddle tab's whole form, with the squad or teammates and the question filled in.
  const [formSeed, setFormSeed] = useState<{ seed: HuddleSeed; n: number } | null>(null);
  const openMeeting = (how: "read" | "say" | "form", seed?: HuddleSeed) => {
    setHuddlePick(null);
    setTab("huddle");
    if (how === "form" && seed) setFormSeed({ seed, n: Date.now() });
    if (how === "say") {
      const until = performance.now() + 2000;
      const look = () => {
        const box = panelRef.current?.querySelector<HTMLElement>(".huddle-composer textarea");
        if (box) box.focus();
        else if (performance.now() < until) requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    }
  };
  // The shown huddle just closed (by you, by itself or by a start): back to the Chat, where its line and summary are.
  const shownStatus = huddleState.huddle ? `${huddleState.huddle.id}:${huddleState.huddle.status}` : null;
  const prevShown = useRef(shownStatus);
  useEffect(() => {
    const was = prevShown.current;
    prevShown.current = shownStatus;
    if (!was || !shownStatus || was.endsWith(":closed") || !shownStatus.endsWith(":closed")) return;
    if (was.split(":")[0] === shownStatus.split(":")[0] && tabPick === "huddle") setTab("chat");
  }, [shownStatus]);
  const {
    openQuestions, backToChat, diffState, formRequest, hasUsage, openOutput, openTab, outputFocus, outputFrom, setLinkFile, setOutputCount,
    setOutputFocus, strip, tab, tabs, ticketUsage, usage, whereShown,
  } = useDrawerTabs({
    ai: ai.id, children, familySize, huddleState, linked0, setTab, slug, tabPick, ticket, tickets,
  });
  const [titleSave, setTitleSave] = useState<"saving" | "saved" | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  // Phones: the panel fits above the keyboard, so the header and the message box both stay in view (as dialogs do).
  const wrapRef = useRef<HTMLDivElement>(null);
  useKeyboardFit(wrapRef, panelRef);
  // The board under this ticket pauses its card motion (cardMotion.ts): the part the panel covers, all of it on a phone.
  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    // offsetLeft ignores the slide-in transform; the backdrop it is measured in is the fixed wrap.
    const update = () => setCoveredFrom((el.parentElement?.getBoundingClientRect().left ?? 0) + el.offsetLeft);
    update();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(el);
    window.addEventListener("resize", update);
    return () => { ro?.disconnect(); window.removeEventListener("resize", update); setCoveredFrom(null); };
  }, []);
  // Closing slides the panel out and fades its backdrop before it goes (at once with reduced motion).
  const [leaving, setLeaving] = useState(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (leaveTimer.current) clearTimeout(leaveTimer.current); }, []);
  const leaveDrawer = useCallback(() => {
    if (leaveTimer.current) return;
    // The changed description's own Back step goes first, or closing would go back too far or leave it behind.
    if (reducedMotion() && !backAsks.current) return closeNow();
    setLeaving(true);
    leaveTimer.current = setTimeout(() => (backAsks.current ? afterBackSteps(closeNow) : closeNow()), reducedMotion() ? 0 : PANEL_LEAVE_MS);
  }, [closeNow]);
  const dirtyDescription = editing && body !== baseBody;
  // On a computer too, Back asks before it drops a changed description. (The phone edits in TicketSheet, a Modal.)
  const backAsks = useRef(false);
  backAsks.current = !phone && dirtyDescription;
  useBackEntry(backAsks.current && !leaving, () => { if (hashIsTicket(location.hash, ticket.id)) onClose(); });
  const [discard, setDiscard] = useState<"drawer" | "editor" | null>(null);
  /** A file open here has text that isn't saved. */
  const [fileText, setFileText] = useState<{ drop?: () => void } | null>(null);
  const onFileDirty = useCallback((dirty: boolean, drop?: () => void) => setFileText(dirty ? { drop } : null), []);
  useEffect(() => {
    onDirty?.(dirtyDescription || !!fileText, () => { cancelEdit(); fileText?.drop?.(); }, !!fileText);
    return () => onDirty?.(false);
  }, [onDirty, dirtyDescription, fileText]);
  /** A file open here asks about text that isn't saved. */
  const openFile = useRef<OpenFile | null>(null);
  const afterFile = (go: () => void) => (openFile.current ? openFile.current.leave(go) : go());
  const onClose = () => description.busy ? undefined : afterFile(() => (dirtyDescription ? setDiscard("drawer") : leaveDrawer()));
  // base: the board's ⌘K, ⌘B, N, ? and B may open their dialogs over the panel.
  const isTopLayer = useLayer(() => { if (!frameEscape()) onClose(); }, { skipInInputs: true, base: true });
  useFocusTrap(panelRef, true, isTopLayer);
  // Esc in a text box here (the chat box, the title, a tag field) leaves the box for the panel and keeps what was typed;
  // the next Esc closes the panel. Boxes that use Esc themselves (the description editor cancels) go first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panel || !escLeavesField(e) || !isTopLayer() || document.querySelector(".overlay")) return;
      if (!panel.contains(e.target as Node)) return;
      e.preventDefault();
      panel.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** The ⋯ menu's Context item: a stamp the chat's Context chip opens on. */
  const [contextRequest, setContextRequest] = useState(0);
  const [confirmBranch, setConfirmBranch] = useState(false);
  // "Move to board…": the dialog, and the board picked in it.
  const [moving, setMoving] = useState<string | null>(null);
  useEffect(() => setMoving(null), [slug, ticket.id]);
  const [confirmStop, setConfirmStop] = useState(false);
  const [linked, setLinked] = useState<ClaudeSession | null>(null);
  const [detailsOpen, setDetailsOpenState] = useState(() => {
    try {
      return localStorage.getItem("ckanban.detailsOpen") !== "0";
    } catch {
      return true;
    }
  });
  // Phones open on the chat full screen; the details live in the sheet the title opens instead of a sidebar.
  const setDetailsOpen = (fn: (v: boolean) => boolean) => {
    if (phone) return setSheet((v) => (v ? null : "open"));
    setDetailsOpenState((v) => {
      const next = fn(v);
      try {
        localStorage.setItem("ckanban.detailsOpen", next ? "1" : "0");
      } catch {}
      return next;
    });
  };
  const detailsShown = !phone && detailsOpen && !aside;
  useEffect(() => {
    // ⌘\ / Ctrl+\ toggles the details column, like a sidebar.
    const onKey = (e: KeyboardEvent) => {
      if (isTopLayer() && e.key === "\\" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setDetailsOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phone]);
  // The desktop sidebar keeps the editable title. The phone sheet saves explicitly.
  const titleRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  // Leaving for the neighbouring ticket: keep a title edit, and don't drop an unsaved description edit.
  const step = (id: string | null | undefined, fresh = false) => {
    if (!id || !nav || editing || confirmDelete || confirmBranch || moving !== null || confirmStop || confirmPark) return;
    afterFile(() => {
      if (title !== shownTitle.current) saveTitle();
      nav.go(id, fresh);
    });
  };
  const { panelKeysRef } = usePanelKeys({ isTopLayer, nav, step });
  const working = ticket.status === "in_progress" || !!ticket.running;
  // Claude's own "did X, next is Y" line, as on the card: in text colour while this run works, muted after it.
  const note = cardNote(ticket, working);
  const noteLine = note && (
    <div key={note.text} className={`head-note${note.fresh ? " fresh" : ""}`} title={`${claude}'s note: ${note.text}`}>{note.text}</div>
  );
  // A main ticket whose tool tickets work: Stop stops them (and it) after a confirm.
  const activeTasks = runningTools(ticket);
  const familyBusy = activeTasks > 0;
  const { stopping, stop } = useStop(slug, ticket, working, (m) => setPanelError(m));
  const { pending, locked, pause, resume, changeRun } = useDeskRun(slug, ticket, stopping, setPanelError);
  const review = !resume && ticket.status === "review";
  // Snoozed in the Tracking row: until when. What waits there unfinished (a question, a block) offers no Mark done,
  // nor does a run resting at the usage limit, which goes on by itself.
  const rests = restText(ticket);
  const unfinished = (!!rests && ticket.snoozed!.attention.kind !== "review") || restsAtLimit(ticket);
  const asksDone = review && !unfinished;
  // Chat unmounts on other tabs. A submitted form can disappear before the board clears its attention.
  const since = ticket.attention?.since;
  const [form, setForm] = useState<{ id: string; since?: string; count: number | null }>();
  const onFormCount = useCallback((count: number | null) => setForm({ id: ticket.id, since, count }), [ticket.id, since]);
  const currentForm = form?.id === ticket.id && form.since === since ? form : undefined;
  const formAttention = ticket.attention?.kind === "questions" && !ticket.attention.step && /^Answer \d+ questions?$/i.test(ticket.attention.label);
  const formClosed = formAttention && currentForm?.count === null;
  const att = formClosed || (working && !waitsForHuddle(ticket)) || (resume && ticket.attention?.kind === "review") ? null : ticket.attention ?? null;
  const mark = useFinishMark(working, ticket);
  const finish = resume ? null : mark;
  // Its own run failed: the chat says why and has Try again.
  const failed = !!att && runFailed(ticket);
  const asksTask = useMemo(() => namedStep(ticket, featRows.map((r) => r.ticket)), [ticket, featRows]);
  const goal = attentionGoal(att && asksTask ? { ...att, stepId: asksTask } : att, failed);
  const questionLabel = currentForm?.count
    ? `Answer ${currentForm.count} question${currentForm.count === 1 ? "" : "s"}`
    : formAttention ? att?.label : null;
  const questionLink = questionLabel && <button type="button" className="question-link" onClick={openQuestions}>{questionLabel}</button>;
  const headerRequest = need?.found === null && (!att || att.kind === "review")
    ? { kind: "questions", label: "Needs your answer" } : att;
  const ps = phoneStatus(ticket, finish, headerRequest, activeTasks);
  useNow(!!rests);
  const bodyRef = useRef<HTMLDivElement>(null);
  const side = useSidebarWidth(bodyRef);
  const headerTitle = useRef<HTMLButtonElement>(null);
  const toggleDetails = () => {
    // The keyboard stays on what was pressed, so the next press closes them; a kept draft takes it.
    if (!detailsShown && editing) requestAnimationFrame(() => bodyInput.current?.focus());
    setDetailsOpen((v) => !v);
  };
  // Beside the Chat page's chat, also over the whole window: the header has that page's ‹ and full screen.
  const framed = inTicketFrame();
  const around = useFrameHead();
  // Beside a teammate's chat that one leads, so this one is quieter. Over the whole window it is the only chat.
  const quiet = framed ? (around ? !around.full : besideChat()) : fromChat;
  /** Two short rows over the tabs: where ‹ leads and the status, then the title with ⋯. */
  const twoRows = framed || fromChat;
  // Another width draws another header: the keyboard stays on the button that was pressed.
  const fullButton = useRef<HTMLButtonElement>(null);
  const fullPressed = useRef(false);
  useEffect(() => {
    if (!fullPressed.current) return;
    fullPressed.current = false;
    fullButton.current?.focus();
  }, [around?.full, phone]);
  const [showDetails, setShowDetails] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  useEffect(() => { setShowDetails(false); setBriefOpen(false); }, [ticket.id]);
  const briefFolded = whereShown && !briefOpen && !editing;
  // Direct actions in the ticket menu.
  const [deskPanel, setDeskPanel] = useState<DeskPanel>(null);
  // Phones: the details sheet under the header's title ("move": opened by M, the keyboard on the current column).
  const [sheet, setSheet] = useState<null | "open" | "move">(null);
  useEffect(() => setSheet(null), [ticket.id]);
  /** The phone's details sheet goes when something it opens would lie under it. Not while its description is edited. */
  const closeDetails = () => {
    if (!phone || !sheet || editing) return;
    headerTitle.current?.focus();
    setSheet(null);
  };
  // Restore focus after the confirmation releases its focus trap, even across a resize.
  const resumeEdit = useRef(false);
  useEffect(() => {
    if (!discard && resumeEdit.current) {
      resumeEdit.current = false;
      bodyInput.current?.focus();
    }
  }, [discard]);
  // The old Ticket tab ("?tab=ticket" in a link, a result card's request): the details live behind the title now, so a
  // phone opens the title's sheet and a computer shows the details column, both over the Chat tab.
  useEffect(() => {
    if (tabPick !== "ticket") return;
    setTab("chat");
    if (phone) setSheet("open");
    else setDetailsOpen(() => true);
  }, [tabPick, phone]);
  // Opens fitted to the sidebar plus the chat's reading column; dragging can make it wider.
  const room = beside ? besideRoom(beside.right) : windowRoom();
  const panel = usePanelWidth((detailsShown || aside ? side.pref : 0) + CHAT_ROOM, room);
  const { dragging, handle } = panel;
  const wide = (tab === "changes" || tab === "huddle") && !panel.custom;
  // Beside the column the board gives way first, then hides behind the ticket (ticketBeside).
  const fitted = beside ? ticketBeside(room.width, wide ? CHANGES_WIDTH : panel.want, panel.custom) : null;
  // In the frame beside the chat the ticket is the whole page, also when that has the whole window.
  const windowWidth = useWindowWidth();
  const width = inTicketFrame() ? windowWidth : fitted ? fitted.width : wide ? clampWidth(CHANGES_WIDTH, room) : panel.width;
  const boardHidden = !!fitted?.boardHidden;
  // The side question: Esc, and on a phone Back, close it before the ticket. It takes the keyboard and gives it back.
  const asideOver = phone || !asideFits(width);
  const asideBox = useRef<HTMLElement>(null);
  const closeAside = () => {
    aside?.close();
    if (!isTouch()) requestAnimationFrame(() => bodyRef.current?.querySelector<HTMLElement>(".panel-main .chat-composer textarea")?.focus({ preventScroll: true }));
  };
  useLayer(closeAside, { active: !!aside });
  useBackEntry(!!aside && asideOver, closeAside);
  useEffect(() => {
    if (!aside) return;
    const pane = asideBox.current;
    const start = pane?.querySelector<HTMLElement>(".qc");
    start?.focus({ preventScroll: true });
    if (isTouch()) return;
    // The message box shows once the chat has loaded. Not if the user went somewhere else meanwhile.
    let tries = 0;
    const timer = setInterval(() => {
      const box = pane?.querySelector<HTMLElement>(".composer textarea:not([disabled])");
      if (box || ++tries > 40) clearInterval(timer);
      if (box && document.activeElement === start) box.focus({ preventScroll: true });
    }, 50);
    return () => clearInterval(timer);
  }, [!!aside]);
  const onWidthRef = useRef(onWidth);
  onWidthRef.current = onWidth;
  useEffect(() => {
    onWidthRef.current?.(phone ? 0 : width);
  }, [width, phone]);
  useEffect(() => () => onWidthRef.current?.(0), []);
  const { links } = useDrawerSync({
    editing, setBaseBody, setBody, setLinked, setOutputCount, showNewTitle: (t) => { if (titleNow.current === shownTitle.current) showTitle(t); }, slug, ticket, titleRef,
  });
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e: any) {
      // Not now in the daemon's start box: a quiet cancel, nothing changed.
      if (!(e instanceof NotStarted)) onError(e.message);
    }
  };
  const saveTitle = async () => {
    const typed = title.trim(), before = shownTitle.current;
    // Nothing typed: an AI may have renamed it while the cursor was here, so its title shows instead of the old one being saved.
    if (!typed || title === before || typed === ticket.title) return showTitle(ticket.title);
    shownTitle.current = title;
    setTitleSave("saving");
    try {
      await api.updateTicket(slug, ticket.id, { title: typed });
      setTitleSave("saved");
      setTimeout(() => setTitleSave((s) => (s === "saved" ? null : s)), 1600);
    } catch (e: any) {
      setTitleSave(null);
      // Still the user's own words: leaving the box again tries again.
      if (shownTitle.current === title) shownTitle.current = before;
      onError(`Title not saved: ${e.message}`);
    }
  };
  const openingEdit = useRef(false);
  const startEdit = async () => {
    if (editing || openingEdit.current) return;
    openingEdit.current = true;
    description.clearError();
    try {
      const fresh = await api.ticket(slug, ticket.id);
      setBody(fresh.body);
      setBaseBody(fresh.body);
    } catch {}
    setShowDetails(false);
    setBriefOpen(true);
    openingEdit.current = false;
    setEditing(true);
  };
  const saveBody = () => {
    if (images.uploading || description.busy) return;
    if (body === baseBody) return setEditing(false);
    void description.save(async signal => {
      const saved = await api.updateTicket(slug, ticket.id, { body, expectedBody: baseBody }, signal);
      if (signal.aborted) return;
      if (saved?.id !== ticket.id || typeof saved.body !== "string") throw new Error("Missing description confirmation.");
      setBody(saved.body);
      setBaseBody(saved.body);
      setEditing(false);
    });
  };
  // Marked Done: on to the next ticket of the column the ticket is in now (in the board's current order, not the column
  // the panel opened in), with prev/next starting over from there, or back to the board after that column's last one,
  // at once rather than after the save, so a close in the meantime can't be undone by a late jump.
  // The drawer may be gone when the save fails, so the error goes to the board's toast.
  // A main ticket with tool tickets: Backlog and Done hold its family, after one confirm.
  const [confirmPark, setConfirmPark] = useState<{ to: "backlog" | "done"; saw: Saw } | null>(null);
  const underway = useUnderway(slug, ticket.id);
  const setStatus = (status: Status, confirmed = false, kind?: Underway, saw?: Saw) => {
    if (isUnderway(slug, ticket.id)) return;
    if (!confirmed && parkNeedsConfirm(ticket, status)) return setConfirmPark({ to: status as "backlog" | "done", saw: sawNeedMe(ticket) });
    // A tracked or snoozed ticket: Need me brings it back, another column takes it out of the Tracking row with the move.
    if (status === "review" && (ticket.tracking?.on || ticket.snoozed)) return onTrack(false);
    const leaves = leavesTracking(ticket, status);
    const finishes = status === "done" && ticket.status !== "done";
    if (leaves || finishes) onMove(status, finishes ? saw : undefined);
    else return act(() => sendStatus(slug, ticket, status, kind));
    if (status !== "done") return;
    const next = nav?.afterDone ? nav.afterDone(ticket.id) : nav?.next;
    if (next) step(next, true);
    else if (!editing) onClose();
  };
  // Every Mark done button here: a second click must not finish the ticket this one opens.
  const clickDone = () => doneClick(() => setStatus("done"));
  const col = COLUMNS.find((c) => c.id === ticket.status);
  // A task (tool ticket) isn't shaped in Planning: no Planning column, no Refine with Claude.
  const isTask = !!ticket.tool;
  const statusOptions = STATUS_MENU.filter((c) => !(isTask && c.id === "planning")).map((c) => ({ value: c.id, label: c.label, hint: columnHint(c.hint, claude) }));
  // A task in Backlog: "start" waits for the user (Start this task), "waits" is started by its main ticket's plan.
  const taskWait = taskStart(ticket);
  const startTarget = startWorkTarget(ticket);
  // Start work starts at once from Backlog and Planning, like the card's (Stop undoes it); a huddle on the ticket still
  // brings up the start box (the server's 409). When the newest proposal card only moves the ticket, Start work here starts through it (cardStartRef), so the card's
  // oneSession and fresh-chat choice are kept, as with the card's own Start work.
  const startWork = () => (startTarget === "planning" ? setStatus("planning", false, "start")
    : cardStartRef.current ? void cardStartRef.current() : setStatus("ready"));
  // Its buttons stand where the Mark done of the ticket before stood.
  const clickStart = () => clickAfterDone(startWork);
  // The chat's newest unapplied proposal (Chat reports it), so ⌘⇧Enter can apply it and start work in one go.
  const applyProposalRef = useRef<((start: boolean) => Promise<void>) | null>(null);
  const cardStartRef = useRef<(() => Promise<void>) | null>(null);
  const [proposalPending, setProposalPending] = useState(false);
  // The newest proposal card shows its own Start work: the phone turn bar doesn't repeat it.
  const [cardOffersStart, setCardOffersStart] = useState(false);
  const onPendingProposal = useCallback((card: CardActions | null) => {
    applyProposalRef.current = card?.apply ?? null;
    cardStartRef.current = card?.start ?? null;
    setProposalPending(!!card?.apply);
    setCardOffersStart(!!card?.offersStart);
  }, []);
  const { goTo, openAtGoal } = useGoTo({ goal, openTab, panelRef, phone, slug, tabs, ticket, tickets, whereShown });
  // Opened (or pressed again on the board while it is open, on another tab) with its button: Open plan leads to the plan,
  // the others to the chat, which does the rest.
  useEffect(() => {
    if (!onWrite) return;
    if (!opensTasks(att)) return setTab("chat");
    onWrite();
    openAtGoal();
  }, [!!onWrite]);
  // The message the row names, not just any card; a task's own panel is never "on screen" here.
  const named = namedCard(ticket)?.id;
  const goalOnScreen = useGoalOnScreen(panelRef, !goal || goal.task ? null : named ? [`[data-send-card="${CSS.escape(named)}"]`] : goal.targets);
  // Every task of a main ticket's plan is done: no Start work; the board moves it to Review, where Mark done shows.
  const finished = runsTasks(ticket) && plan.finished;
  // A main ticket whose tasks already run (or wait in its running plan): no Start work, even while it sits in Planning.
  const tasksRun = tasksUnderWay(ticket);
  const offersStart = !resume && !working && !finished && !tasksRun && taskWait !== "waits" && (ticket.status === "backlog" || ticket.status === "planning");
  // "/" (and ⌘K "Write a message"): the Chat tab, with the cursor in its message box.
  const focusComposer = () => {
    setTab("chat");
    requestAnimationFrame(() => panelRef.current?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus());
  };
  const addMoreTickets = focusComposer;
  const next = nextStep({ status: ticket.status, working: working || stopping || pending, resume, proposalPending, planFinished: finished });
  const nextStepRef = useRef(() => {});
  nextStepRef.current = () => {
    if (next === "resume") void changeRun();
    else if (next === "apply" || next === "apply-start") applyProposalRef.current?.(next === "apply-start");
    else if (next === "start" && offersStart) startWork();
    else if (next === "done" && !unfinished) setStatus("done");
  };
  useEffect(() => {
    // ⌘⇧Enter / Ctrl+Shift+Enter: the ticket's next step (apply proposal & start work, Start work, Mark done), also while typing.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || !e.shiftKey || !(e.metaKey || e.ctrlKey) || e.altKey || e.isComposing) return;
      if (document.querySelector(".overlay")) return;
      e.preventDefault();
      // Held down it stays one step: Mark done opens the next ticket, which the same press must not finish too.
      if (!e.repeat) nextStepRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // A: go to what needs the user; .: the ⋯ menu; E: edit the description; R: Refine with Claude (Backlog); P: pin / unpin; M: move to a column; [ ]: previous / next tab;
  // /: the message box.
  // Only when the panel has the keyboard.
  const letterRef = useRef<(k: string) => boolean>(() => false);
  letterRef.current = (k) => {
    if (k === "e" && !editing) {
      if (phone) setSheet("open");
      else setDetailsOpen(() => true);
      return startEdit(), true;
    }
    if (k === "r" && !working && !editing && !isTask && ticket.status === "backlog") return setStatus("planning"), true;
    if (k === "p" && canPin) return togglePin(), true;
    if (k === "m") return openStatusPicker(), true;
    if (k === "/") return focusComposer(), true;
    if (k === "a" && goal && !working) return goTo(), true;
    if (k === ".") return openMenu();
    if (k === "[" || k === "]") {
      const to = stepTab<typeof tabPick>(tabs, tab, k === "]" ? 1 : -1);
      if (to) openTab(to);
      return !!to;
    }
    return false;
  };
  // ⌘. / Ctrl+.: Stop Claude, after a confirm; also while typing.
  const stopKeyRef = useRef(() => {});
  stopKeyRef.current = () => { if ((working || familyBusy) && !stopping) setConfirmStop(true); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isStopKey(e) || document.querySelector(".overlay")) return;
      e.preventDefault();
      stopKeyRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !panelKeysRef.current(e)) return;
      const k = e.key.toLowerCase();
      // Held down, P pins once.
      if ((e.repeat && k === "p") || letterRef.current(k)) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // 📌 Pin to the top of its column; a Done ticket can only be unpinned (the board unpins it at Done).
  const pinned = !!ticket.pinnedAt;
  const canPin = !!onPin && (pinned || ticket.status !== "done");
  const togglePin = () => onPin?.(!pinned);
  // M uses the same column picker as a click.
  const openStatusPicker = () => {
    if (phone) return setSheet("move");
    const trigger = panelRef.current?.querySelector<HTMLButtonElement>(".status-pill .select-trigger");
    trigger?.focus();
    trigger?.click();
  };
  // "." opens the ⋯ menu, which puts the keyboard on its first item.
  const openMenu = () => {
    const trigger = panelRef.current?.querySelector<HTMLButtonElement>(".ticket-menu-wrap > .more-btn");
    trigger?.click();
    return !!trigger;
  };
  const cancelEdit = () => { setBody(baseBody); setEditing(false); images.clearError(); };
  const escapeEdit = () => {
    cancelEdit();
    panelRef.current?.focus({ preventScroll: true });
  };

  // This ticket's ⌘K entries, read when the command bar opens (ticketActions.ts). Same handlers as the buttons and keys.
  const actionsRef = useRef<() => CommandAction[]>(() => []);
  actionsRef.current = () => {
    const list: CommandAction[] = [];
    const add = (id: string, label: string, run: () => void, keys?: string[], hint = "this ticket") =>
      list.push({ id: `ticket-${id}`, label, hint, keys, run: afterBar(run) });
    if (goal && !working) add("goal", "Go to what needs you", goTo, ["A"], att?.label ?? "this ticket");
    add("message", `Write a message to ${claude}`, focusComposer, ["/"]);
    if (next === "resume") add("resume", "Resume", changeRun, [MOD, "Shift", "Enter"]);
    if (!resume && ticket.status !== "done" && (finished || asksDone)) add("done", "Mark done", () => setStatus("done"), next === "done" ? [MOD, "Shift", "Enter"] : undefined);
    if (offersStart) add("start", isTask ? "Start this task" : "Start work", startWork, next === "start" ? [MOD, "Shift", "Enter"] : undefined);
    if (!working && !editing && !isTask && ticket.status === "backlog") add("refine", `Refine with ${aiName}`, () => setStatus("planning"), ["R"]);
    if (canPin) add("pin", pinned ? "Unpin" : "Pin to top", togglePin, ["P"]);
    add("move", "Move to a column…", openStatusPicker, ["M"]);
    if (!editing) add("edit", "Edit the description", () => letterRef.current("e"), ["E"]);
    if ((working || familyBusy) && !stopping) add("stop", familyBusy ? "Stop this ticket and its tasks…" : `Stop ${claude}…`, () => setConfirmStop(true), [MOD, "."]);
    if (!phone) add("menu", "More actions…", openMenu, ["."]);
    add("delete", "Delete ticket…", () => setConfirmDelete(true));
    return list;
  };
  useEffect(() => provideTicketActions(() => actionsRef.current()), []);

  // The plan used, for the details: "6% of 5-hour · 1.2% of week" (null while unknown). Codex:
  // its own plan's share; Gemini and Grok: "Not reported by Gemini".
  const usagePlan = usagePlanOf(ai.id);
  // On a phone the run cost joins the column's help line when it is the only result chip.
  // The column's help line: only while the ticket waits or is stuck, not while Claude works or once it is finished.
  // Nor on Tracking only: what it asks shows by itself.
  const colHelp = !resume && !rests && !ticket.tracking?.on && !!col && !working && !familyBusy && ticket.status !== "done" && !finished;
  // What the ticket waits on, for the status pill's tooltip (the pill itself only says "Your turn").
  const attLabel = att ? (att.kind === "limit" ? limitLabel(ticket) : att.label) : "";
  // Someone rests here: the desk's bar says that and what to do, so the header and the phone's turn bar don't.
  const restsHere = ticket.desk?.state === "rest" || ticket.desk?.state === "pick";
  // Nor while a meeting looks at the work: there is nothing to check until it answers.
  const inMeeting = !!ticket.desk?.meeting;
  const colLabel = placeLabel(boardColumnOf(ticket));
  // The details sheet's line under the teammate: what it does now. Its own run: the time and the current step (as the
  // card shows it, quiet lines left out); tasks or a huddle at work: the status words; else Paused, Waiting to start or Idle.
  const nowStep = ticket.lastActivity && !quietActivity(ticket.lastActivity) ? ticket.lastActivity : null;
  const doingWords = ps.own ? null : ps.busy || ps.count ? ps.label : resume ? "Paused"
    : ticket.status === "ready" && !ticket.running ? "Waiting to start" : null;
  const doing = ps.own ? <span className="ts-live">{ticket.runStartedAt ? <>Working for <Elapsed since={ticket.runStartedAt} sep={false} /></> : "Working"}{nowStep && <>: {nowStep}</>}</span>
    : doingWords ?? <>Idle{ticket.runEndedAt && <> · last ran {timeAgo(ticket.runEndedAt)}</>}</>;
  const knownTags = useContext(KnownTags);
  const tagEditor = (
    <TagEditor tags={ticket.tags ?? []} suggested={ticket.suggestedTags ?? []} known={knownTags}
      onChange={(tags) => api.updateTicket(slug, ticket.id, { tags }).catch((e) => onError(`Tags not saved: ${e.message}`))}
      onSuggested={(suggestedTags) => api.updateTicket(slug, ticket.id, { suggestedTags }).catch((e) => onError(`Tags not saved: ${e.message}`))} />
  );
  // The board's done check applies to this ticket (its own work, not skipped, not finished).
  const checkOn = !!profile.doneCheck?.trim() && !ticket.skipDoneCheck && ticket.status !== "done";
  // The desktop title box's handlers.
  const titleProps = {
    value: title, "aria-label": "Title",
    // The title wraps visually. Replace pasted line breaks with spaces.
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setTitle(e.target.value.replace(/\s*\n\s*/g, " ")),
    // Esc's blur runs with this render's title: then the box holds the board's title again, and nothing is saved.
    onBlur: () => { if (titleNow.current === shownTitle.current) showTitle(ticket.title); else void saveTitle(); },
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      // Enter saves (on blur) and gives the keyboard back to the panel; Esc reverts, then leaves the same way (see above).
      if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); panelRef.current?.focus({ preventScroll: true }); }
      else if (e.key === "Escape") { showTitle(ticket.title); titleNow.current = ticket.title; e.currentTarget.blur(); }
    },
  };
  // Status, actions, links and the description: a sidebar on wider screens, the title sheet on phones.
  const workDetails = ticket.branch && <TicketWorkDetails key={ticket.id} branch={ticket.branch} />;
  const teammate = ticket.desk?.state === "empty" ? "Empty desk" : <>{claude}<DeletedMark who={ownerId} /></>;
  const planChip = usage && hasUsage ? usageChipText(usage, ai.id) : null;
  // A ticket that never had a chat holds nothing in mind: no "Chat memory used", no "Context" in ⋯.
  const hadChat = !!(ticket.sessionStarted || ticket.running || ticket.runCount > 0 || ticket.session || ticket.earlierSessions?.length);
  const onContext = hadChat && (ai.capabilities.contextPanel || ai.capabilities.contextTotal) ? () => { setTab("chat"); setContextRequest(Date.now()); } : undefined;
  // What the next reply runs on; a tap opens the window "Teammate and model" in ⋯ opens. Nobody at the desk: nothing.
  const seated = ticket.desk?.state !== "empty" && !!settings.who;
  const modelLink = seated && (
    <button type="button" className={`ts-row model-link${phone ? "" : " model-row"}`} aria-haspopup="dialog"
      aria-label={`${framed && !phone ? `${claude}, model` : "Model"}: ${settings.known ? settings.effective.text : "loading"}`} title={phone ? undefined : "Change the teammate, model or effort"} onClick={() => setDeskPanel("switch")}>
      {/* Over the whole window the header doesn't name the teammate. */}
      {!phone && <span>{framed ? teammate : "Model"}</span>}
      <span className="ts-row-value">{settings.known && settings.effective.text}<ChevronRightIcon size={12} aria-hidden /></span>
    </button>
  );
  const modelUsed = seated && settings.known && settings.usedOther && <span className="model-used"><UsedVersion model={settings.usedOther} /></span>;
  const extras: React.ComponentProps<typeof TicketExtras> = {
    slug, ticketId: ticket.id, cost: planChip, costTitle: usage ? usageChipTitle(usage, ai.id) : undefined, onCost: () => openTab("usage"),
    onContext,
  };
  const notices = <>
    {otherAi && <AiNote name={aiName} caps={ai.capabilities} />}
    {ticket.notice && <div className="banner info inline notice" role="status">
      <span>{ticket.notice}</span>
      <button className="icon-btn" aria-label="Dismiss" onClick={() => api.updateTicket(slug, ticket.id, { notice: null }).catch((e) => onError(e.message))}><CloseIcon size={12} /></button>
    </div>}
  </>;
  const { choices, dialog } = useRunChoices(profile, ticket, onError);
  const meetingOpen = !!huddle && !huddle.cancelledAt && huddle.status !== "closed"
    && (!ticket.desk?.meeting || ticket.desk.meeting.id === huddle.id);
  const menu = <TicketMenu ticket={ticket} working={working} shareAs={phone ? claude : undefined} live={!!(ticket.terminalOpen || linked?.live)}
    slug={slug} pin={canPin ? { on: pinned, toggle: togglePin } : undefined}
    nav={phone ? undefined : { next: nav?.next ? () => step(nav.next) : undefined, prev: nav?.prev ? () => step(nav.prev) : undefined,
      off: editing ? "Save or cancel the description first" : undefined }}
    runSettings={{ value: settings.effective.text, carryLocked: locked, pause: pause && !pending && !stopping ? changeRun : undefined, onOpen: () => setDeskPanel("switch") }}
    doneCheck={profile.doneCheck?.trim() ? () => act(() => api.updateTicket(slug, ticket.id, { skipDoneCheck: !ticket.skipDoneCheck })) : undefined}
    tracking={ticket.tool ? undefined : () => onTrack(!ticket.tracking?.on)}
    onBranch={() => setConfirmBranch(true)} canBranch={ai.capabilities.branch}
    onMoveToBoard={moveTo?.boards.length ? () => setMoving(ticket.id) : undefined}
    onCheckPr={() => act(() => api.checkPr(slug, ticket.id))}
    meetingOpen={meetingOpen} onHuddle={() => setDeskPanel(meetingOpen ? "look" : "meeting")}
    onCarry={() => setDeskPanel("carry")} onInvite={() => { openTab("chat"); setAskRequest({ handle: "", n: Date.now() }); }}
    onContext={onContext}
    onDelete={() => setConfirmDelete(true)} />;
  const footer = <>
    <div className="ticket-overrides">
      {choices.filter(c => c.explicit).map(c => <button type="button" className="ts-row" key={c.label} onClick={c.show}>
        <span>{c.label}</span><span className="ts-row-value">{c.value}</span>
      </button>)}
    </div>
    <div className="action-stack">
      {goal && !(questionLabel && formAttention) && !working && (phone ? att && !(need && !need.onScreen) : !goalOnScreen) && (
        <button className="btn primary goal-btn" onClick={() => { if (phone) setSheet(null); goTo(); }} title={`${att!.label}: show me where (A)`}>{goal.button}<KeyHint keys="A" /></button>
      )}
      {working && !familyBusy && <button className="btn danger outline" disabled={stopping} onClick={stop} title={`Stop ${claude} (${MOD}.)`}>{stopping ? "Stopping…" : `Stop ${claude}`}<KeyHint keys="⌘." /></button>}
      {familyBusy && <button className="btn danger outline" disabled={stopping} onClick={() => setConfirmStop(true)} title={`Stop this ticket and its running tasks (${MOD}.)`}>{stopping ? "Stopping…" : "Stop"}<KeyHint keys="⌘." /></button>}
      {finished && <PlanFinished ticket={ticket} total={plan.total} onAddMore={addMoreTickets} />}
      {offersStart && (
        <button className={`btn ${goal ? "" : "primary"}`} disabled={!!underway}
          onClick={clickStart} title={`${isTask ? `${claude} works on it now, like its main ticket's other tasks` : startTarget === "planning" ? `${claude} interviews you first` : `${claude} works on its own`} (${proposalPending ? `${MOD}⇧Enter starts with the proposed ticket` : `${MOD}⇧Enter`})`}>
          {underway === "start" ? "Starting…" : isTask ? "Start this task" : "Start work"}{!proposalPending && <KeyHint keys="⌘⇧↵" />}
        </button>
      )}
      {!working && !isTask && ticket.status === "backlog" && (
        <button className="btn" disabled={!!underway} onClick={() => setStatus("planning")} title={`Move to Planning: ${claude} interviews you (R)`}>
          {underway === "plan" ? "Moving…" : `Refine with ${aiName}`}<KeyHint keys={startTarget === "planning" && !proposalPending ? "⌘⇧↵ · R" : "R"} />
        </button>
      )}
      {asksDone && (
        <button className={`btn ${ticket.prUrl || goal || familyBusy ? "" : "primary"}`} onClick={clickDone} title={next === "done" ? `Mark done (${MOD}⇧Enter)` : "Mark done"}>Mark done{!working && <KeyHint keys={proposalPending ? "⌘⇧↵ after Update ticket" : "⌘⇧↵"} />}</button>
      )}
    </div>

  </>;
  const details = (
    <div className="panel-details">
      {!phone && <div className="details-heading">
        <strong>Ticket details</strong>
        <button type="button" className="icon-btn" aria-label="Close details" onClick={() => {
          setDetailsOpen(() => false);
          headerTitle.current?.focus();
        }}><CloseIcon /></button>
      </div>}
      <div className="details-upper">
        {!phone && !editing && <div className="details-intro">
          <div className="ts-title">
            <textarea rows={1} ref={titleRef} className="title-input" data-saved={ticket.title} {...titleProps} />
          </div>
          <div className="details-tags-top">{tagEditor}</div>
          {modelLink}
          {modelUsed}
          {detailsShown && <StatusPill disabled={!!underway} details ticket={ticket} paused={resume} onPick={setStatus} />}
        </div>}
        {ticket.runPlan && <Steps ticket={ticket} plan={ticket.runPlan}
          live={ticket.desk?.state !== "done" && (planLive(ticket, ticket.runPlan, !!ticket.running) || !!ticket.desk?.step)} />}
        <section className="details-desc">
          {!editing && <div className="section-head brief-tabs">
            <button className="view-brief" aria-pressed={!showDetails} onClick={() => setShowDetails(false)}>Brief</button>
            <button className="view-details" aria-pressed={showDetails} onClick={() => setShowDetails(true)}>Details</button>
            {!showDetails && <button className="btn ghost small" onClick={startEdit} title="Edit the description (E)">Edit<KeyHint keys="E" /></button>}
          </div>}
          {!showDetails && <>
            {whereShown && !editing && <WhereWeAre slug={slug} ticket={ticket} tickets={tickets} onOpen={() => openTab("family")} onOpenTicket={onOpenTicket} />}
            {whereShown && !editing && <button className="fold-head brief-toggle" aria-expanded={briefOpen} onClick={() => setBriefOpen(v => !v)}>
              <span className="fold-title">Original brief</span><span className="fold-chev side" aria-hidden>▸</span>
            </button>}
            {briefFolded ? null : editing ? (
              <div className="desc-edit">
                <DescriptionEditor readOnly={description.busy} ariaLabel="Description" slug={slug} ticketId={ticket.id} value={body} setValue={setBody} images={images} inputRef={bodyInput} autoFocus fill
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.shiftKey) saveBody();
                    else if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (dirtyDescription) setDiscard("editor");
                      else escapeEdit();
                    }
                  }} />
                {description.error && <div className="form-error" role="alert">{description.error}</div>}
                <div className="form-actions">
                  <button className="btn ghost" disabled={description.busy} onClick={() => dirtyDescription ? setDiscard("editor") : cancelEdit()} title="Cancel (Esc)">Cancel<KeyHint keys="Esc" /></button>
                  <button className="btn primary" disabled={description.busy || images.uploading} onClick={saveBody} title={`Save (${MOD}Enter)`}><span aria-live="polite">{description.busy ? "Saving…" : images.uploading ? "Uploading…" : "Save"}</span><KeyHint keys="⌘↵" /></button>
                </div>
              </div>
            ) : (
              <div className="desc-scroll">
                {body.trim() ? (
                  <div className="body-view" onDoubleClick={startEdit}><Markdown text={body} wholeLinks commands={descCommands} /></div>
                ) : (
                  <div className="muted small">No description yet. {ticket.status === "planning" ? `${claude} can propose one in the chat.` : ""}</div>
                )}
              </div>
            )}
          </>}
        </section>
        {showDetails && <div className="details-pinned">
          <h3 className="sec-h">Organization</h3>
          <div className="details-group">
            {ticket.source?.url && (
              <a className="btn icon-label" href={safeHref(ticket.source.url)} target="_blank" rel="noreferrer" title={ticket.source.label}>
                Open in {ticket.source.provider} <ExternalIcon size={12} />
              </a>
            )}
            <PrList ticket={ticket} review={review} />
            {ticket.prUrl && review && <PrBox profile={profile} ticket={ticket as Ticket & { prUrl: string }} onError={onError} />}

            {ticket.branchedFrom && (
              <div className="field-row">
                <span className="field-key" title="This ticket started as a copy of that one's conversation and work">Copied from</span>
                {branchedFrom ? (
                  <button className="link-btn ticket-link" onClick={() => onOpenTicket(branchedFrom.id)}>{branchedFrom.title}</button>
                ) : (
                  <span className="muted small">Source ticket was deleted</span>
                )}
              </div>
            )}
            {branches.length > 0 && (
              <div className="field-row">
                <span className="field-key" title="Tickets copied from this one">Copies</span>
                <span className="dep-list">
                  {branches.map((b) => <button key={b.id} className="link-btn ticket-link" onClick={() => onOpenTicket(b.id)}>{b.title}</button>)}
                </span>
              </div>
            )}
            {(ticket.followUp || ticket.followUpStopped) && (
              <div className="field-row">
                <span className="field-key" title={`${claude} comes back to this ticket by itself at that time`}>Follow-up</span>
                <span><FollowUpChip slug={slug} ticket={ticket} onError={onError} /></span>
              </div>
            )}
            {followUps.length > 0 && (
              <div className="field-row">
                <span className="field-key" title="Work asked for in this ticket's chat after it ran">Follow-up work</span>
                <span className="dep-list">
                  {followUps.map((f) => <button key={f.id} className="link-btn ticket-link" onClick={() => onOpenTicket(f.id)}>{f.title}</button>)}
                </span>
              </div>
            )}
            <PartOfField slug={slug} ticket={ticket} tickets={tickets} onOpenTicket={onOpenTicket} onError={onError} />
            {deps.length > 0 && (
              <div className="field-row">
                <span className="field-key" title="A running plan starts this ticket once these are done">Waits for</span>
                <span className="dep-list">
                  {deps.map((d) => typeof d === "string"
                    ? <span key={d} className="muted small">{familyHere ? `${d} (missing)` : "Not loaded yet"}</span>
                    : <button key={d.id} className="link-btn ticket-link" onClick={() => onOpenTicket(d.id)}>{d.title}</button>)}
                </span>
              </div>
            )}

            {/* Rarely set by hand (plans and update_ticket set it), so only shown once the ticket has needs. */}
            {!!ticket.needs?.length && <NeedsField slug={slug} ticket={ticket} onError={onError} />}

            {!!links.length && (
              <div className="result-chips" aria-label="Results">
                {links.slice(0, LINK_CHIPS).map((l) => (
                  <a key={l.url} className="result-chip" href={safeHref(l.url)} target="_blank" rel="noreferrer"
                    title={l.source === "share" ? `Share link: ${l.url}` : l.url}>
                    {l.source === "share" ? <LinkIcon size={12} /> : <ExternalIcon size={12} />} {l.label}
                  </a>
                ))}
                {links.length > LINK_CHIPS && (
                  <button className="result-chip" onClick={() => { setOutputFocus(null); setTab("outputs"); }} title="All links are in the Outputs tab">
                    +{links.length - LINK_CHIPS} more
                  </button>
                )}
              </div>
            )}
            <OldChatNote slug={slug} ticket={ticket} working={working} feature={whereShown} onError={onError} />
          </div>
          <h3 className="sec-h">Chat and work</h3>
          <div className="details-group">
            {(detailsShown || phone) && <TicketExtras {...extras} onClose={phone ? () => setSheet(null) : undefined} />}
            {workDetails}
          </div>
        </div>}
        {!editing && <div className="ticket-status">
          {!phone && <>{noteLine}{notices}</>}
          {/* Phones: Claude's note ("did X, next is Y") sits here too; the header keeps the title and one status line. */}
          {phone && note && (
            <div className="field-row">
              <span className="field-key">Note</span>
              {noteLine}
            </div>
          )}
          {/* Phones: the header has room for the title only, so "Done check on" sits here. */}
          {phone && checkOn && (
            <div className="field-row">
              <span className="field-key">Done check</span>
              <span className="head-check" title={`The board runs ${profile.doneCheck!.trim()} before this ticket can end as done`}>On · skip it in the ⋯ menu</span>
            </div>
          )}
          {/* Not while the desk says otherwise: nobody sits here, or whoever does rests. The phone's sheet says the status
              already (what the teammate does, Change status): there only a waiting task's line adds something. */}
          {colHelp && (!phone || taskWait) && !restsHere && !inMeeting && ticket.desk?.state !== "empty" && (
            <p className="field-help">
              {taskWait ? TASK_START_HINT[taskWait] : att?.kind === "questions" ? `Your turn: ${turnReason(att)}`
                : <>{col!.claude && <SparkIcon className="icon spark" />}{columnHint(col!.hint, claude)}</>}
            </p>
          )}
        </div>}
      </div>
      {!phone && !editing && <div className="ticket-footer">{footer}</div>}
    </div>
  );
  const reason = turnReason(att, attLabel);
  const activity = ps.label;
  // Computers: what the ticket waits on or how it ended, in the phone's words, beside the column. Failed and blocked are red.
  const endedWell = ticket.outcome === "done" && (ps.tone === "ok" || ps.label === colLabel);
  const stateText = !questionLink && !ps.count && !finish && !resume && (headerRequest || (endedWell && !rests && !restsHere && ps.label !== colLabel)) ? (
    <span className={`head-state tone-${ps.tone}`} title={attLabel || undefined}>· {ps.label}</span>
  ) : null;
  const face = !settings.who ? <EmptySeat size={28} /> : <DeskFace mate={{ ...deskMate(settings.who, { ai: ai.id, saved: settings.saved }), handle: sits, gone: names.deleted?.(settings.who) !== undefined }} size={28} ai={false}
                state={deskView(ticket, ai.id, { phone, now: Date.now(), need: need?.found === null ? need : null, found: need?.found }).state} />;
  const who = <span className="ticket-teammate">{teammate}</span>;
  // A phone and the ticket beside the chat, also in full screen: one status in the top row, a dot (a spinner while it
  // works) and words. A press opens the details, which have Change status, or goes to the open question.
  const headStatus = (
    <span className={`pw-status tone-${questionLabel ? "warn" : ps.tone}`}>
      {questionLabel ? (
        <button type="button" className="pw-details question-link" onClick={openQuestions} aria-label={questionLabel} title="Go to the question">
          <span className="pw-dot" aria-hidden />
          {/* "Answer 1 question", in a narrow drawer "1 question" (styles.css). */}
          <span className="pw-word"><span className="pw-verb">Answer </span>{questionLabel.replace(/^Answer /, "")}</span>
        </button>
      ) : (
        <button type="button" className="pw-details" onClick={phone ? () => setSheet("open") : toggleDetails} aria-haspopup={phone ? "dialog" : undefined} aria-expanded={phone ? undefined : detailsShown}
          aria-label={`${resume ? activity : `${colLabel}, ${activity}`}. Ticket details`} title={`${activity}\nTicket details and Change status`}>
          <span className={`pw-dot${ps.icon ? " mark" : ps.busy || ps.count ? " busy" : ""}`} aria-hidden>{ps.icon}</span>
          <span className="pw-word" role={ps.count ? "status" : undefined}>{activity}</span>
        </button>
      )}
    </span>
  );
  const chips = <>
    <SameFilesChip ticket={ticket} onOpenTicket={onOpenTicket} />
    <BigChangeChip slug={slug} ticket={ticket} onError={onError} />
    {checkOn && <span className="head-check" title={`The board runs ${profile.doneCheck!.trim()} before this ticket can end as done. Skip it in the ⋯ menu.`}>Done check on</span>}
  </>;
  const jobChip = <TicketJobChip jobs={jobs} ticketId={ticket.id} onOpen={onOpenJobs} />;
  // The outer page's bar has both buttons while it shows.
  const inFrame = !!around && !around.bar;
  const headBack = around ? inFrame && (
    <button type="button" className="btn ghost head-back" onClick={nested ? onClose : frameBack} title={nested ? backLabel : undefined} aria-label={nested ? backLabel : undefined}>
      <ChevronLeftIcon size={16} /> <span>{nested ? "Back" : around.back}</span>
    </button>
  ) : fromChat && !nested ? (
    <button type="button" className="btn ghost head-back" onClick={onClose}><ChevronLeftIcon size={16} /> <span>Chat</span></button>
  ) : (phone || nested) && <button className="icon-btn phone-back" onClick={onClose} aria-label={backLabel ?? "Back to the board"}><ChevronLeftIcon size={20} /></button>;
  const headFull = inFrame && !around!.only && (
    <button ref={fullButton} type="button" className="icon-btn head-full" aria-label={around!.full ? "Back beside the chat" : "Full screen"} title={around!.full ? "Back beside the chat (Esc)" : "Full screen"}
      onClick={() => { fullPressed.current = true; frameFull(!around!.full); }}>{around!.full ? <RestoreIcon size={16} /> : <MaximizeIcon size={16} />}</button>
  );
  // Review follows the result on both sizes. Phone prompts that still need action stay above the composer.
  // A person's message has its own buttons in the chat, so no prompt repeats them.
  const goalLabel = att?.kind === "share" ? null : goal?.button ?? null;
  const turn = turnStep({ status: ticket.status, working, att, goalLabel, reason, finished, isTask,
    taskWaits: taskWait === "waits", proposalPending, cardOffersStart, tasksRun, comesBack: !!ticket.followUp && !ticket.followUp.missedAt, snoozed: rests ? ticket.snoozed!.attention.kind : undefined });
  const stepRun = turn?.kind === "goal" ? goTo : turn?.kind === "start" ? clickStart : clickDone;
  // For questions, the chat hands in its own "show the open form" (the chip's), so the bar replaces the chip.
  const turnBar = !resume && !(questionLabel && formAttention) && turn && (phone || turn.kind === "done") && !restsHere && !inMeeting && !need?.found ? {
    inline: turn.kind === "done",
    start: turn.kind === "start",
    retry: turn.kind === "goal" && failed,
    forForm: turn.kind === "goal" && goal?.targets[0] === ".qcard:not(.answered)",
    render: (openForm: (() => void) | null, retry: { run: () => void; off: boolean } | null) => turn.kind === "done" ? (
      <div className="ticket-review">
        <button className="btn" onClick={stepRun}><CheckIcon size={16} aria-hidden />Mark done</button>
        <span>After you review the result</span>
      </div>
    ) : (
      <div className={`turn-bar tone-${turn.tone}`} role="status">
        <span className="turn-bar-text"><b>{att ? "Your turn:" : "Next:"}</b> {turn.text}</span>
        {retry ? <button type="button" className="btn small turn-bar-btn" disabled={retry.off} onClick={retry.run}>Try again</button>
          : <button type="button" className="btn small turn-bar-btn" disabled={turn.kind === "start" && !!underway} onClick={openForm ?? stepRun}>{turn.kind === "start" && underway === "start" ? "Starting…" : turn.label}</button>}
      </div>
    ),
  } : null;
  const rename = async (t: string) => {
    await api.updateTicket(slug, ticket.id, { title: t });
    showTitle(t);
  };
  // The strip's numbers: this open's answers, or the last open's until they come (useDrawerTabs).
  const { meeting } = strip, outputs = strip.outputs + links.length;
  const tabLabel: Record<DrawerTab, React.ReactNode> = {
    ticket: "Ticket",
    chat: <>Chat{working && !phone && !framed && <span className="dot" role="img" aria-label={`${claude} is working`} />}</>,
    family: tally.total > 0 ? (
      <>Tasks<span className={`tab-count ${ticket.plan?.state === "stuck" ? "warn" : tally.done === tally.total ? "ok" : ""}`}
        title={`${tally.done} of ${tally.total} tasks done`}>{tally.done}/{tally.total}</span></>
    ) : <>Tasks</>,
    huddle: (
      <>
        Huddle{meeting && meeting.status !== "closed" && <span className={`tab-count${meeting.status === "live" ? " ok" : ""}`}>{members(meeting).length}</span>}
        {meeting && meeting.status !== "closed" && !!meeting.forYou && (
          <span className="for-you-pill" title={`${meeting.forYou} ${meeting.forYou === 1 ? "message tags" : "messages tag"} you`}>{meeting.forYou}</span>
        )}
        {meeting?.status === "live" && meeting.participants.some((p) => p.status === "working") && <span className="dot" />}
      </>
    ),
    changes: <>Changes{strip.changes > 0 && <span className="tab-count" title={`${strip.changes} files`}>{strip.changes}</span>}</>,
    outputs: <>Outputs{outputs > 0 && <span className="tab-count" title={`${outputs} outputs`}>{outputs}</span>}</>,
    usage: <>Usage{strip.usagePct && (
      <span className="tab-count" title={`Share of your ${usagePlan === "codex" ? "Codex " : ""}5-hour plan window`}>{strip.usagePct}</span>
    )}</>,
  };
  return (
    <ChatTeammate.Provider value={settings.who ? { handle: settings.who, name: claude } : null}><DeskName.Provider value={unnamed ? UNNAMED : sits}>
    <FileLinksProvider slug={slug} ticketId={ticket.id} ticket={ticket} back={tab === "chat" && !sheet ? "Chat" : undefined}
      ticketWidth={phone ? undefined : width} view={tab} panel={panelRef} onOpen={closeDetails} onDirty={onFileDirty} fileRef={openFile}>
    <div ref={wrapRef} className={`drawer-wrap${quiet ? " quiet-chat" : ""}${slideIn ? "" : " no-fade"}${leaving ? " leaving" : ""}${beside ? " beside-panels" : ""}${!beside && top ? " below-top" : ""}`}
      // A custom property, not an inline top: useKeyboardFit clears the wrap's inline top when it mounts.
      style={beside ? { right: beside.right, top: beside.top } : top ? ({ "--drawer-top": `${top}px` } as CSSProperties) : undefined} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside ref={panelRef} className={`panel ${aside && phone ? "aside-full " : ""}${dragging ? "resizing" : ""} ${slideIn ? "" : "no-slide"}${leaving ? " leaving" : ""}`} role="dialog" aria-modal="true" aria-label={ticket.title} style={{ width }} tabIndex={-1}>
        <div className="drawer-resize" role="separator" aria-orientation="vertical" aria-label="Resize panel" tabIndex={0}
          title="Drag to resize · double-click to reset" {...handle} />

        <header className={`panel-head${phone || framed ? " slim" : ""}`}>
          {/* The page's heading for screen readers (the visible title opens details). */}
          <h2 className="sr-only">{ticket.title}</h2>
          {/* Row 1, on a phone and beside the chat: ‹, the status, then ⋯ or full screen; the title has the row below. Else the
              title (on a computer's board with its status line under it), then the buttons, on the title's first line. */}
          <div className="head-row1">
            {(phone || framed) && headBack}
            {!phone && boardHidden && (
              <button className="btn ghost small icon-label board-back" onClick={onClose} title="The window is too narrow for the board beside this ticket and the side panels: close the ticket to see the board">
                <ChevronLeftIcon size={14} /> Board
              </button>
            )}
            {phone && <>{headStatus}<span className="head-gap" /></>}
            {/* Keep one line for the title and leave the status controls reachable in narrow panels. */}
            {!phone && (
              <div className="head-who">
                {/* This board is in no menu, so its name stands here. */}
                {profile.ofTeammate && <span className="head-board">{profile.name}</span>}
                <div className="head-title-line">
                  <span className="title-toggle">
                    <button ref={headerTitle} type="button" className="ticket-title" title={`${title || ticket.title}\n${detailsShown ? "Hide" : "Show"} details (${MOD}\\)`} aria-expanded={detailsShown}
                      aria-label={`Ticket details: ${title || ticket.title}`} onClick={toggleDetails}><b className="pw-title">{title || ticket.title}</b></button>
                    <KeyHint keys="⌘\" />
                  </span>
                  {pinned && canPin && (
                    <button type="button" className="icon-btn title-pin" aria-label="Pinned to top. Unpin" title="Pinned to the top of its column. Click to unpin (P)"
                      onClick={() => { headerTitle.current?.focus(); togglePin(); }}><PinIcon size={14} /></button>
                  )}
                  <span className="save-state" aria-live="polite">
                    {titleSave === "saving" && <span className="muted small">Saving…</span>}
                    {titleSave === "saved" && <span className="saved small"><CheckIcon size={12} /> Saved</span>}
                  </span>
                </div>
                {framed ? <>{headStatus}{chips}</> : <div className="head-status">
                  <span className="ticket-face">{face}{who}</span>
                  {questionLink && <>· {questionLink}</>}
                  {!questionLink && ps.count && <span className="ticket-activity" role="status">· {activity}</span>}
                  {/* The pill says it too, but isn't here while the details show. */}
                  {rests && !phone && detailsOpen && !editing && !resume && <span>· {rests}</span>}
                  {(phone || !detailsOpen || editing) && <StatusPill disabled={!!underway} ticket={ticket} paused={resume} onPick={setStatus} />}
                  {finish ? finishBadge(finish) : stateText}
                  {!ps.count && !resume && !finish && !rests && !headerRequest && !restsHere && !featureBusy(ticket) && !endedWell && (ticket.huddleBusy ? huddleBadge(ticket) : outcomeBadge(ticket, false))}
                  {chips}
                </div>}
              </div>
            )}
            {phone && twoRows ? headFull : <>
              {jobChip}
              {!phone && <ShareButton slug={slug} ticket={ticket} ai={claude} />}
              {menu}
              {!phone && (framed ? headFull : <button className="icon-btn head-close" onClick={onClose} aria-label="Close" title="Close (Esc)"><CloseIcon /><KeyHint keys="Esc" /></button>)}
            </>}
            {dialog}
          </div>
          {phone && <div className="head-row1 head-name">
            {/* The title on up to two lines; it opens the details sheet, which also has the teammate and the model. */}
            <div className="phone-who">
              {profile.ofTeammate && <span className="head-board">{profile.name}</span>}
              <button ref={headerTitle} type="button" className="ticket-title" onClick={() => setSheet("open")} aria-haspopup="dialog"
                aria-label={`Ticket details: ${title || ticket.title}`}><b className="pw-title">{title || ticket.title}</b></button>
            </div>
            {twoRows && <>{jobChip}{menu}</>}
          </div>}
          {/* Phones: the "Same files" warning gets its own slim line under the title (desktop: in the status line). */}
          {phone && (sameFilesOthers(ticket).length > 0 || !!bigChangeOf(ticket)) && (
            <div className="head-same-files">
              <SameFilesChip ticket={ticket} onOpenTicket={onOpenTicket} />
              <BigChangeChip slug={slug} ticket={ticket} onError={onError} />
            </div>
          )}
          <div className="head-row2">
            <TicketViews key={ticket.id} tab={tab} tabs={tabs} labels={tabLabel} onPick={openTab} />
            {resume && <button className="btn primary" disabled={pending || stopping}
              title={`Resume (${MOD}⇧Enter)`} onClick={changeRun}>Resume</button>}
          </div>
        </header>

        <TicketDesk key={`${slug}/${ticket.id}`} slug={slug} profile={profile} ticket={ticket} huddle={huddle} result={meetingResult} need={need} hideFormPrompt={!!questionLabel || !!formClosed} failureShown={failed && tab === "chat"} goalLabel={goalLabel === REPLY ? "Answer" : goalLabel} onGoal={goTo}
          sheet={deskPanel} selectSheet={setDeskPanel} settings={settings}
          locked={locked} pausing={pending || stopping} onPause={pause ? changeRun : undefined} onStarted={() => void huddleState.reload()} onError={onError}
          onOpenMeeting={openMeeting}
          closeDetails={closeDetails}
          renderDetails={phone && sheet ? (desk) => (
            <TicketSheet face={face} tags={tagEditor} footer={footer} editing={editing} teammate={teammate} model={modelLink} modelUsed={modelUsed} doing={doing} title={title || ticket.title} focusMove={sheet === "move"}
              // An edited description asks before the sheet closes (Esc, ×, swipe, Back); closing drops the edit.
              guard={!description.busy && dirtyDescription} onClose={() => { if (description.busy) return; if (phone && editing) cancelEdit(); setSheet(null); }}
              desk={<>
                {notices}
                {desk}
              </>}
              details={<div className={`panel-ticket ${editing ? "editing" : ""}`}>{details}</div>}
              moveOff={!!underway} columns={statusOptions} current={boardColumnOf(ticket)} onMove={(s) => setStatus(menuPick(ticket, s as Status))}
              onRename={rename} />
          ) : undefined}
          onAddMate={onOpenTeam && (() => onOpenTeam({ action: "new" }))} />

        <div ref={bodyRef} className={`panel-body ${aside ? (asideOver ? "aside-over" : "aside-beside") : detailsShown ? "" : "details-closed"} ${side.dragging ? "resizing" : ""}`}
          id="ticket-tabpanel" role="tabpanel" aria-labelledby={`ticket-tab-${tab}`}
          style={{ "--side-w": `${side.width}px` } as React.CSSProperties}>
          {!phone && details}

          {detailsShown && (
            <div className="sidebar-resize" role="separator" aria-orientation="vertical" aria-label="Resize details"
              aria-valuenow={side.width} tabIndex={0} title="Drag to resize · double-click to reset" {...side.handle} />
          )}

          {aside && <section className="panel-aside" ref={asideBox} aria-label="Side question">{aside.chat}</section>}

          <div className="panel-main">
            <ShareBanner ticket={{ slug, id: ticket.id }} onOpen={onOpenShared} />
            {panelError && (
              <div className="banner error inline panel-error" role="alert">
                <span>{panelError}</span>
                <button className="icon-btn" aria-label="Dismiss" onClick={() => setPanelError(null)}><CloseIcon /></button>
              </div>
            )}
            <FixChecksBanner slug={slug} ticket={ticket} onError={onError} />
            {/* The task waits for the user to sign in to a site in a board browser; its chat shows the same card. */}
            <SignInPauseBanner slug={slug} ticket={ticket} onError={onError} />
            {stallWait(ticket) && (
              <WaitBanner line={`Stalled · no output for ${ticket.stalled!.minutes} min`}
                details="A tool call may be stuck, or it's just a long step. Nothing is killed unless you choose to."
                actions={(open) => <StallActions slug={slug} ticket={ticket} onError={onError} small secondary={open} />} />
            )}
            {tab === "family" ? (
              <div className="panel-scroll panel-tasks">
                <FamilyTab slug={slug} profile={profile} ticket={ticket} tickets={tickets} planTasks={ownTasks} onOpenTicket={onOpenTicket} onError={onError}
                  onMarkDone={resume ? undefined : clickDone} onAddMore={addMoreTickets} />
              </div>
            ) : tab === "huddle" ? (
              <HuddlePanel slug={slug} ticket={ticket} tickets={tickets} state={huddleState} onError={onError} seed={formSeed && (!huddleSeed || formSeed.n > huddleSeed.n) ? formSeed : huddleSeed ?? null} onSelect={setHuddlePick}
                onOpenOutput={(name) => openOutput(name)}
                onOpenChat={() => setTab("chat")} onOpenTicket={onOpenTicket} onOpenTeam={onOpenTeam} />
            ) : tab === "changes" ? (
              <Changes slug={slug} ticket={ticket} state={diffState} onSent={() => setTab("chat")} onError={onError} />
            ) : tab === "usage" ? (
              <div className="panel-scroll panel-usage"><UsagePanel usage={usage} error={ticketUsage.error} onRetry={ticketUsage.reload} ai={ai.id} /></div>
            ) : tab === "outputs" ? (
              <div className="panel-scroll panel-outputs"><Outputs slug={slug} ticket={ticket} onCount={setOutputCount} focus={outputFocus} from={outputFrom} onBackToChat={backToChat} onShowChat={() => setTab("chat")} onOpenFile={(name) => setLinkFile({ id: ticket.id, name })} /></div>
            ) : (
              <>
              <LiveTabCard key={`live-${ticket.id}`} slug={slug} ticketId={ticket.id} running={!!ticket.running} />
              <Chat onDeleted={() => { if (hashIsTicket(location.hash, ticket.id)) closeNow(); }} slug={slug} ticket={ticket} tickets={tickets} contextRequest={contextRequest} boardAi={profile.provider} onOpenTicket={onOpenTicket} onError={onError} onPendingProposal={onPendingProposal} onFilesChanged={diffState.reload}
                inDrawer
                onOpenTasks={tabs.includes("family") ? () => openTab("family") : undefined}
                huddle={huddle} meetingResult={meetingResult} onOpenHuddle={() => setTab("huddle")} onOpenTeam={onOpenTeam}
                onOpenOutput={openOutput} formRequest={formRequest} onFormCount={onFormCount} onNeed={setNeed} askRequest={askRequest} turnBar={turnBar} onWrite={onWrite} quiet={quiet} />
              </>
            )}
          </div>
        </div>

        {discard && (
          <ConfirmDialog title="Discard draft?" confirmLabel="Discard"
            onCancel={() => {
              resumeEdit.current = true;
              if (phone) setSheet("open");
              else setDetailsOpen(() => true);
              setDiscard(null);
            }}
            onConfirm={() => {
              setDiscard(null);
              if (discard === "drawer") leaveDrawer();
              else escapeEdit();
            }}>
            <p>What you typed here will be lost.</p>
          </ConfirmDialog>
        )}
        {ticket.error?.startsWith("corrupt") && <div className="banner error inline"><pre>{ticket.error}</pre></div>}
        {confirmStop && (
          <ConfirmDialog title={stopTitle(ticket, claude)} confirmLabel={familyBusy ? "Stop all" : `Stop ${claude}`} busyLabel="Stopping…"
            onCancel={() => setConfirmStop(false)}
            onConfirm={async () => {
              if (familyBusy) await api.stop(slug, ticket.id);
              else if (working) stop();
              setConfirmStop(false);
            }}>
            {familyBusy
              ? <p>Its running tasks stop now and queued ones don't start. Tickets you added to the feature keep going.{planOf(ticket.familyCard?.plan, "fiveHour") !== null && ` It used ${planPct(planOf(ticket.familyCard?.plan, "fiveHour"))} of your 5-hour plan window so far.`}</p>
              : <p>{claude} stops working on this ticket now. You can start it again later.</p>}
          </ConfirmDialog>
        )}
        {confirmPark && (
          <ConfirmDialog title={parkTitle(ticket, confirmPark.to)} confirmLabel={confirmPark.to === "done" ? "Move to Done" : "Move to Backlog"} busyLabel="Moving…" tone="primary"
            onCancel={() => setConfirmPark(null)}
            onConfirm={() => { const { to, saw } = confirmPark; setConfirmPark(null); setStatus(to, true, undefined, saw); }}>
            <p>{parkText(ticket)}</p>
          </ConfirmDialog>
        )}
        {confirmBranch && (
          <ConfirmDialog title="Try another direction?" confirmLabel="Copy ticket" busyLabel="Copying…" tone="primary"
            onCancel={() => setConfirmBranch(false)}
            onConfirm={async () => { await branchTicket(slug, ticket, onOpenTicket); setConfirmBranch(false); }}>
            <p>Creates a copy of this ticket in Planning with this conversation{ticket.branch ? " and the work it has saved so far" : ""}. Take the copy in another direction; this ticket stays as it is.</p>
          </ConfirmDialog>
        )}
        {moving === ticket.id && moveTo && (
          <MoveBoardDialog key={`${slug}/${ticket.id}/${ticket.updatedAt}`} slug={slug} ticket={ticket} moveTo={moveTo}
            onCancel={() => setMoving(null)} onMoved={leaveDrawer} />
        )}
        {confirmDelete && (
          <DeleteTicketDialog slug={slug} ticket={ticket} onCancel={() => setConfirmDelete(false)} onDeleted={leaveDrawer} />
        )}
      </aside>
    </div>
    </FileLinksProvider>
    </DeskName.Provider></ChatTeammate.Provider>
  );
}
