import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { type Profile, type Ticket } from "../lib/api";
import { onlyBaseLayers, searchMayOpen } from "../lib/layers";
import { FRAME_SEARCH, frameSearch } from "./ticketFrame";
import { digitBoards } from "../lib/boardOrder";
import { boardDigit, cardDir, cardKey, goStep, type GoPage, inDock, isBoardPickerKey, isGoKey, isInboxKey, isNeedsYouKey, isTyping, isUndoKey, panelBoardKey, stepBoard, stepCard } from "./keynav";
import type { PanelId } from "./panelState";
import { undoLatest } from "../components/toast";
import { cardGrid, firstCard, focusedCard, focusedCardId, focusCard, onStop } from "./hash";

/** The board's window-wide keyboard shortcuts (moved from App.tsx). */
export function useAppKeys({
  board, chatOn, newTicket, openChat, openId, openPanel, phone, profileDialog, profiles,
  setBoardSwitcher, setCmdCard, setCommandBar, setMoveAsk, setNewTicket, setShortcuts,
  slug, switchBoard, tickets, off = false, barless = false,
}: {
  /** The ticket beside the chat (ticketFrame.ts): the page around it has the keys, and ⌘K here asks it for its search. */
  off?: boolean;
  /** The Chat page on a computer: no board picker, Terminal or Files there, so ⌘B, B, Ctrl+` and F do nothing. */
  barless?: boolean;
  /** A board is open: pages that need one are in the "Go to…" list. */
  board: boolean;
  /** The Chat page is on: it is in that list too. */
  chatOn: boolean;
  newTicket: boolean;
  /** C: the first floating AI's chat window. */
  openChat: () => void;
  openId: string | null;
  openPanel: (id: PanelId) => void;
  phone: boolean;
  profileDialog: "new" | null;
  profiles: Profile[] | null;
  setBoardSwitcher: Dispatch<SetStateAction<boolean>>;
  setCmdCard: Dispatch<SetStateAction<string | null>>;
  setCommandBar: Dispatch<SetStateAction<boolean | string>>;
  setMoveAsk: Dispatch<SetStateAction<string | null>>;
  setNewTicket: Dispatch<SetStateAction<boolean>>;
  setShortcuts: Dispatch<SetStateAction<boolean>>;
  slug: string | null;
  switchBoard: (to: string) => void;
  tickets: Ticket[];
}) {
  // Latest values for the window key handler below, which is bound once per dialog state.
  const live = useRef({ openChat, profiles, tickets, markDone: (_id: string) => {}, togglePin: (_id: string) => {}, openInbox: () => {}, openTeam: () => {}, search: () => {}, goPage: (_page: GoPage) => {}, addNew: (): boolean => false, needsYou: () => {} });

  // G, then a letter (GoTo.tsx draws the list). The ref says the list is open before it is drawn, so G S typed fast works.
  const [goOpen, setGoOpen] = useState(false);
  const going = useRef(false);
  const goFrom = useRef<Element | null>(null);
  const openGo = () => {
    going.current = true;
    goFrom.current = document.activeElement;
    setGoOpen(true);
  };
  /** Closes the list and gives the keyboard back to where it was; `page`: then opens that page. */
  const closeGo = useCallback((page?: GoPage) => {
    if (!going.current) return;
    going.current = false;
    setGoOpen(false);
    const at = document.activeElement;
    if ((!at || at === document.body || at.closest(".goto")) && goFrom.current instanceof HTMLElement && goFrom.current.isConnected) goFrom.current.focus({ preventScroll: true });
    if (page) live.current.goPage(page);
  }, []);
  const hasBoard = useRef(board);
  hasBoard.current = board;
  const hasChat = useRef(chatOn);
  hasChat.current = chatOn;
  // Capture: the key belongs to the list, so nothing under it (a card, the ticket panel, the Inbox) sees it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!going.current) return;
      e.stopImmediatePropagation();
      // The browser's own ⌘ and Ctrl keys (copy, reload) still work.
      if (!e.metaKey && !e.ctrlKey && !e.altKey) e.preventDefault();
      const step = goStep(e, hasBoard.current, hasChat.current);
      if (step) closeGo(step === "close" ? undefined : step);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [closeGo]);

  // Shortcuts: N new ticket, / search, ? cheatsheet, Ctrl+` Terminal and F Files (each opens or focuses its panel over the board), T the Team page,
  // C the first floating AI's chat window,
  // ⌘K command bar (tickets on every board, actions, boards), I the Inbox, U the newest toast's Undo,
  // B or ⌘B board picker, [ ] previous / next board, 1…9 board N, J/K/H/L or arrows select a card;
  // on a focused card P pins or unpins, M moves to a column, D marks a Review card done. G then a letter opens a page,
  // Shift+N adds a new one on Schedules, Automations or Team, V filters the board to what needs you.
  // With a ticket panel open (and it has the keyboard) only N, ?, B, F, T, C, G, U, ⌘K and ⌘B; single keys stay quiet while
  // typing and inside the panel. Esc is handled by the panel and dialogs (one layer at a time, see layers.ts).
  useEffect(() => {
    const openSearch = () => {
      // Works without a board too, and over the ticket panel (its own entries join the list); a second ⌘K closes the bar.
      const free = searchMayOpen();
      setCmdCard(focusedCardId());
      setCommandBar((o) => (o ? false : free));
    };
    const isSearchKey = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k";
    if (off) {
      const onSearchKey = (e: KeyboardEvent) => {
        if (!isSearchKey(e) || (e.target as HTMLElement | null)?.closest?.(".xterm")) return;
        e.preventDefault();
        // A window over the ticket keeps the keyboard, as on the board.
        if (!e.repeat && onlyBaseLayers()) frameSearch();
      };
      window.addEventListener("keydown", onSearchKey);
      return () => window.removeEventListener("keydown", onSearchKey);
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === "`") {
        e.preventDefault();
        if (slug && !barless) openPanel("terminal");
        return;
      }
      if (isSearchKey(e)) {
        if ((e.target as HTMLElement | null)?.closest?.(".xterm")) return;
        e.preventDefault();
        openSearch();
        return;
      }
      const boards = live.current.profiles ?? [];
      if (isBoardPickerKey(e)) {
        if ((e.target as HTMLElement | null)?.closest?.(".xterm")) return;
        e.preventDefault();
        if (barless) return;
        // Like ⌘K: works from a text field and over the ticket panel too, and a second ⌘B closes the picker.
        const free = onlyBaseLayers();
        setBoardSwitcher((o) => (o ? false : free && boards.length > 0));
        return;
      }
      const at = boards.findIndex((p) => p.slug === slug);
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e) || inDock(e)) return;
      // U: the newest toast's Undo (Moved…, Snoozed…), from the board, the ticket panel or the open Inbox; not over a dialog.
      if (isUndoKey(e)) {
        // Held down, it takes back one move.
        if (e.repeat || (!document.querySelector(".overlay") && undoLatest())) e.preventDefault();
        return;
      }
      if (profileDialog || newTicket || !onlyBaseLayers() || document.querySelector(".overlay")) return;
      if (openId) {
        // The ticket panel has the keyboard (nothing above it, nothing typed into): N, ? and B still work.
        const k = e.defaultPrevented ? null : panelBoardKey(e);
        if (!k) return;
        e.preventDefault();
        if (k === "go") { if (!phone) openGo(); }
        else if (k === "new") { if (slug) setNewTicket(true); }
        else if (k === "shortcuts") setShortcuts(true);
        else if (k === "files") { if (slug && !barless) openPanel(k); }
        else if (k === "team") { if (slug) live.current.openTeam(); }
        else if (k === "chat") { if (slug) live.current.openChat(); }
        else if (boards.length && !barless) setBoardSwitcher(true);
        return;
      }
      if (isGoKey(e)) {
        // Phones have no list; a picked-up card (Space) is dropped or moved first.
        if (phone || document.querySelector(".sortable-card[aria-pressed='true']")) return;
        e.preventDefault();
        openGo();
        return;
      }
      // Plain 1…9 (Alt+digit is taken by Chrome's tab switching); the ticket panel's questions form uses digits too.
      const digit = e.shiftKey || e.isComposing ? null : boardDigit(e.code);
      if (digit !== null) {
        const to = digitBoards(boards)[digit];
        if (!to) return;
        e.preventDefault();
        switchBoard(to.slug);
        return;
      }
      const dir = e.shiftKey && e.key.startsWith("Arrow") ? null : cardDir(e.key);
      if (dir) {
        // A picked-up card (Space) moves with the arrows instead: leave those to the drag.
        if (!slug || e.defaultPrevented || document.querySelector(".sortable-card[aria-pressed='true']")) return;
        // Arrows on a focused button or menu trigger belong to it, except the board's own stops (cards, the Tracking row,
        // "See all"); J/K/H/L work from anywhere.
        const focus = document.activeElement;
        if (e.key.startsWith("Arrow") && focus && focus !== document.body && !onStop(focus)) return;
        const grid = cardGrid();
        const next = stepCard(grid.map((c) => c.length), focusedCard(grid), dir, firstCard(grid));
        if (!next) return;
        e.preventDefault();
        focusCard(next, grid);
        return;
      }
      // S, P, M and D on a focused card (elsewhere they do nothing).
      // One press is one card: D puts the keyboard on the next card, which the same press must not finish too.
      const card = cardKey(e);
      if (card && e.repeat) return e.preventDefault();
      const cardId = card && focusedCardId();
      if (card && cardId) {
        e.preventDefault();
        if (card === "pin") live.current.togglePin(cardId);
        else if (card === "move") setMoveAsk(cardId);
        else live.current.markDone(cardId);
        return;
      }
      if (isInboxKey(e)) {
        e.preventDefault();
        live.current.openInbox();
      } else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        if (e.shiftKey && live.current.addNew()) return;
        if (slug) setNewTicket(true);
      } else if (isNeedsYouKey(e)) {
        e.preventDefault();
        live.current.needsYou();
      } else if (e.key === "/") {
        e.preventDefault();
        live.current.search();
      } else if (e.key === "?") {
        e.preventDefault();
        setShortcuts(true);
      } else if (e.key === "f" || e.key === "F") {
        if (!slug || barless) return;
        e.preventDefault();
        openPanel("files");
      } else if (e.key === "t" || e.key === "T") {
        e.preventDefault();
        if (slug) live.current.openTeam();
      } else if (e.key === "c" || e.key === "C") {
        if (!slug) return;
        e.preventDefault();
        live.current.openChat();
      } else if (e.key === "b" || e.key === "B") {
        if (barless) return;
        e.preventDefault();
        if (boards.length) setBoardSwitcher(true);
      } else if (e.key === "[" || e.key === "]") {
        const to = boards[stepBoard(boards.length, at, e.key === "]" ? 1 : -1)];
        if (!to) return;
        e.preventDefault();
        switchBoard(to.slug);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(FRAME_SEARCH, openSearch);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener(FRAME_SEARCH, openSearch); };
  }, [off, openId, profileDialog, newTicket, phone, slug, switchBoard, barless]);
  return { live, goOpen, closeGo };
}
