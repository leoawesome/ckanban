import { boardNeedLabel } from "./appState";
import { useMemo, useRef, useState } from "react";
import type { Profile } from "../lib/api";
import { avatarColor, avatarLetter } from "../features/avatar/avatar";
import { fuzzyMatch } from "../lib/fuzzy";
import { boardDigit, GO_PAGES, goKeys } from "./keynav";
import { ChevronDownIcon, ChevronRightIcon, MoreIcon, SearchIcon } from "../components/icons";
import { type BoardMove, digitBoards, LESS_USED, orderBoards } from "../lib/boardOrder";
import { useKeptActive } from "../hooks/useKeptActive";
import { usePhone } from "../hooks/usePhone";
import { useBoardMoves } from "./boardMoves";
import { Keys } from "../components/KeyHint";
import { Modal } from "../components/Modal";
import { isMac } from "../lib/platform";

export const MOD = isMac ? "⌘" : "Ctrl";

// Every row matches a real handler (App.tsx, TicketDrawer.tsx, Inbox.tsx, Changes.tsx, Dock.tsx, QuickChat.tsx, …). Single keys stay
// quiet while typing in a field and inside the bottom panel.
const GROUPS: { title: string; keys: [string[], string][] }[] = [
  {
    title: "Boards",
    keys: [
      [[MOD, "K"], "Command bar: tickets on every board, actions, boards (with a ticket open, its actions too)"],
      [[MOD, "B"], "Switch board (from anywhere, even while typing)"],
      [["B"], "Switch board (also with a ticket open)"],
      [["[", "]"], "Previous / next board (on the board)"],
      [["1…9"], "Go to board 1–9 (on the board)"],
    ],
  },
  {
    title: "Go to a page",
    keys: [
      [["G"], "Show the list of pages, then press a letter (also with a ticket open)"],
      ...GO_PAGES.map((p): [string[], string] => [goKeys(p.id), p.label]),
      [["Esc"], "Close the list (so does G again, or any other key)"],
    ],
  },
  {
    title: "Board",
    keys: [
      [["N"], "New ticket (also with a ticket open)"],
      [["Shift", "N"], "On Schedules, Automations and Team: add a schedule, an automation or a teammate"],
      [["V"], "Show only what needs you, again to show everything (on the board)"],
      [["/"], "Search tickets"],
      [["/"], "On Team and Memory: the page's Find box, when it has one"],
      [["Esc"], "In the search box: clear it, again to leave it"],
      [["I"], "Open Inbox across all boards"],
      [["U"], "Undo, while a note with Undo shows (Moved…, Snoozed…, Pinned…)"],
      [["Ctrl", "`"], "Terminal panel: opens it, or puts the keyboard in it (in the board folder)"],
      [["F"], "Files panel (also with a ticket open)"],
      [["T"], "Team page: teammates, squads, huddles (also with a ticket open)"],
      [["Esc"], "In the panel: leave a text box, again to close the panel (not in the Terminal)"],
      [["C"], "Chat with the first floating AI (also with a ticket open)"],
      [[MOD, "Shift", "O"], "In a chat window: start a new chat (even while typing)"],
      [["Esc"], "In a chat window: minimise it (the reply keeps going)"],
      [["?"], "This list (also with a ticket open)"],
      [["Hold", MOD], "Show key hints on buttons"],
    ],
  },
  {
    title: "New ticket dialog",
    keys: [
      [[MOD, "Enter"], "Start (planning or work, by how the ticket is set)"],
      [[MOD, "S"], "Save for later (Backlog, nothing runs)"],
      [[MOD, "I"], "Switch Ask first / Just do it"],
      [["Esc"], "Close (asks first when you typed something)"],
    ],
  },
  {
    title: "Cards",
    keys: [
      [["J", "K", "H", "L", "↑", "↓", "←", "→"], "Select a card, Tracking or Done's \"See all\""],
      [["Enter"], "Open the ticket"],
      [["P"], "Pin to the top of its column / unpin (a focused card)"],
      [["M"], "Move to a column (a focused card)"],
      [["D"], "Mark done (a focused card that is ready to check)"],
      [["Space"], "Pick up / drop the card"],
      [["↑", "↓", "←", "→"], "Move a picked-up card"],
      [["Esc"], "Cancel the move"],
    ],
  },
  {
    title: "Inbox",
    keys: [
      [["I"], "Open it (on the board)"],
      [["↑", "↓"], "Select an entry"],
      [["Home", "End"], "First / last entry"],
      [["Enter"], "Open the ticket (Answer / Open)"],
      [["D"], "Mark done"],
      [["S"], "Snooze for a day / unsnooze (on the Older row: snooze them all)"],
      [["Esc"], "Back to the board"],
    ],
  },
  {
    title: "Ticket panel",
    keys: [
      [["↑", "↓", "K", "J"], "Previous / next ticket"],
      [["Alt", "↑", "↓"], "Previous / next ticket, also while typing"],
      [[MOD, "Shift", "Enter"], "Next step: start work (updating the ticket from a proposal first) / mark done"],
      [["/"], "Write a message (opens the Chat tab)"],
      [["Enter"], "Send a chat message"],
      [["Shift", "Enter"], "New line"],
      [["Esc"], "In a text box: leave it (what you typed stays)"],
      [["E"], "Edit the description"],
      [["A"], "Go to what needs you (when something waits)"],
      [["."], "Open the ⋯ menu (↑ ↓ and Enter pick)"],
      [["R"], "Refine with your teammate (Backlog)"],
      [["P"], "Pin to the top of its column / unpin"],
      [["M"], "Move to a column (Status)"],
      [["[", "]"], "Previous / next tab"],
      [[MOD, "."], "Stop your teammate (asks first)"],
      [[MOD, "Enter"], "Save the description"],
      [["Esc"], "Cancel the description edit"],
      [[MOD, "\\"], "Show / hide details"],
      [[MOD, "K"], "This ticket's actions: go to what needs you, mark done, delete…"],
      [["↑", "↓", "C"], "Changes tab, on a line's +: other lines, comment on it"],
      [["Esc"], "Close (one layer at a time)"],
    ],
  },
  {
    title: "Browser inside the app",
    keys: [
      [["Esc"], "In the page: goes to the page, again closes the browser (from full screen: beside the chat first)"],
      [["Esc"], "On its own bar: close the browser (a changed address goes back first)"],
      [["F6"], "From the page to the browser's own bar"],
    ],
  },
  {
    title: "Floating chat (on a computer)",
    keys: [
      [["O"], "New chat"],
      [[",", "K"], "Previous chat in the list (up)"],
      [[".", "J"], "Next chat in the list (down)"],
      [["M", "/"], "Write a message (into the message box)"],
      [["Enter"], "Send"],
      [["Shift", "Enter"], "New line"],
      [["Esc"], "Minimise it (the reply keeps going)"],
    ],
  },
  {
    title: "In forms and lists",
    keys: [
      [["Esc"], "Close the dialog or menu on top (one at a time)"],
      [["↑", "↓", "Enter"], "Lists (⌘K, board picker, Move to column): pick, then open"],
      [["1…9"], "Board picker (nothing typed) and Move to column: that row"],
      [["Alt", "↑", "↓"], "Board picker, on a board's six dots (Tab): move it up / down"],
      [[MOD, "Home", "End"], "Command bar: first / last result"],
      [["1…9"], "Your teammate's questions: pick that answer (one more: your own answer)"],
      [["Enter"], "Your teammate's questions: next question, then send"],
      [["←"], "Your teammate's questions: back one question"],
      [["↑"], "Empty chat box: edit your queued message"],
    ],
  },
];

/** Pages that are only there while they are switched on. */
const TRIAL = new Set(GO_PAGES.filter((p) => p.trial).map((p) => p.label));

/** What does nothing on the Chat page on a computer: it has no top bar (`barless` in App.tsx). */
const NEEDS_BAR = new Set(["Switch board (from anywhere, even while typing)", "Switch board (also with a ticket open)",
  "Terminal panel: opens it, or puts the keyboard in it (in the board folder)", "Files panel (also with a ticket open)",
  "In the panel: leave a text box, again to close the panel (not in the Terminal)"]);

export function ShortcutsDialog({ chat, barless, onClose }: {
  /** The Chat page is on. */
  chat?: boolean;
  /** The Chat page is showing, without the top bar. */
  barless?: boolean;
  onClose: () => void;
}) {
  return (
    <Modal title="Keyboard shortcuts" onClose={onClose}>
      <div className="form shortcuts">
        {GROUPS.map((g) => (
          <section key={g.title}>
            <h4>{g.title}</h4>
            <dl>
              {g.keys.filter(([, what]) => (chat || !TRIAL.has(what)) && !(barless && NEEDS_BAR.has(what))).map(([keys, what]) => (
                <div key={what} className="shortcut-row">
                  <dt><Keys keys={keys} /></dt>
                  <dd>{what}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Modal>
  );
}

/** Lower is better; null = no match. Letters must appear in order; word starts and runs score best. */
export const fuzzyScore = (text: string, query: string): number | null => fuzzyMatch(text, query)?.score ?? null;

const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");

/**
 * B: type part of a board name, Enter switches. Main boards first, then a folded "Less used" group (the board's
 * `lessUsed` flag). Each row's dots put it elsewhere, also in the other group (boardMoves.tsx); its ⋯ has the same
 * choices, and on a phone the dots stand in its place. No dots in a search. The 1…9 hints are on main boards only, as the board keys are.
 * Arrow keys move over the rows on screen, so folded rows are skipped. A search lists matches from both groups.
 */
export function BoardSwitcher({ profiles, current, needYou, onPick, onClose, onMove }: {
  profiles: Profile[]; current: string | null; needYou: Map<string, number>; onPick: (slug: string) => void; onClose: () => void;
  onMove: (move: BoardMove) => void;
}) {
  const [q, setQ] = useState("");
  const phone = usePhone();
  const listed = useMemo(() => orderBoards(profiles), [profiles]);
  // Folded by default, unless the board you are on is in it (so "Current" is on screen).
  const [open, setOpen] = useState(() => listed.some((p) => p.lessUsed && p.slug === current));
  // A board put in the folded group by its menu stays on screen, with the focus.
  const moves = useBoardMoves({ boards: listed, folded: !open, onMove, onRegroup: (lessUsed) => { if (lessUsed) setOpen(true); } });
  const ordered = moves.boards;
  const cut = moves.line.indexOf(LESS_USED);
  // During a drag too: the numbers a drop would give.
  const numbers = new Map(moves.line.slice(0, Math.min(cut, 9)).map((slug, i) => [slug, i + 1]));
  const input = useRef<HTMLInputElement>(null);
  const low = ordered.filter((p) => p.lessUsed);
  const searching = !!q.trim();
  const shown = useMemo(() => {
    if (!searching) return ordered.filter((p) => open || !p.lessUsed);
    return ordered.map((p) => ({ p, s: fuzzyScore(p.name, q) ?? fuzzyScore(p.slug, q) }))
      .filter((y) => y.s !== null).sort((a, b) => a.s! - b.s!).map((y) => y.p);
  }, [ordered, q, searching, open]);
  const [active, setActive] = useState(() => Math.max(0, shown.findIndex((p) => p.slug === current)));
  useKeptActive(shown.map((p) => `${q}/${p.slug}`), active, setActive, (i) => { document.getElementById(`bs-${shown[i]?.slug}`)?.scrollIntoView({ block: "nearest" }); });
  const pick = (i: number) => shown[i] && onPick(shown[i].slug);
  const lowNeed = low.reduce((n, p) => n + (needYou.get(p.slug) ?? 0), 0);
  // Rows before the Less used header (all of them while searching); `shown` lists main boards first.
  const mainCount = searching ? shown.length : shown.filter((p) => !p.lessUsed).length;
  const toggleGroup = () => {
    // Folding hides the active row when it is a Less used one: go back to the last main board.
    if (open && active >= mainCount) setActive(Math.max(0, mainCount - 1));
    setOpen((o) => !o);
    moves.closeMenu();
  };

  const row = (p: Profile, i: number) => {
    const need = needYou.get(p.slug);
    const num = numbers.get(p.slug);
    const menuOpen = moves.menu === p.slug;
    const dots = !searching && moves.grip(p, { tab: i === active, back: (e) => { input.current?.focus(); onArrow(e); } });
    return (
      <div key={p.slug} className="bs-row-wrap" {...moves.row(p.slug)}>
        <div id={`bs-${p.slug}`} role="option" aria-selected={i === active}
          className={`bs-row${i === active ? " active" : ""}${p.slug === current ? " current" : ""}${moves.line.indexOf(p.slug) > cut ? " low" : ""}`}
          onMouseEnter={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(i)}>
          {!phone && dots}
          <span className="profile-avatar" style={{ background: avatarColor(p.slug) }} aria-hidden>{avatarLetter(p.name)}</span>
          <span className="profile-body">
            <span className="profile-name">{p.name}</span>
            <span className="profile-path" title={p.path}>{tilde(p.path)}</span>
          </span>
          {!!need && <span className="need-chip">{boardNeedLabel(need)}</span>}
          {p.slug === current && <span className="bs-current">Current</span>}
          {num && <kbd aria-label={`Key ${num}`}>{num}</kbd>}
          {phone && dots ? dots : (
            <button type="button" className={`icon-btn bs-more${menuOpen ? " open" : ""}`} tabIndex={i === active ? 0 : -1}
              aria-label={`Options for ${p.name}`} aria-haspopup="menu" aria-expanded={menuOpen}
              onClick={(e) => { e.stopPropagation(); moves.toggle(p.slug, e.currentTarget, e.detail === 0); }}>
              <MoreIcon size={16} />
            </button>
          )}
        </div>
        {moves.choices(p, searching)}
      </div>
    );
  };

  const onArrow = (e: { key: string; preventDefault: () => void }) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    moves.closeMenu();
    setActive((a) => (e.key === "ArrowDown" ? Math.min(shown.length - 1, a + 1) : Math.max(0, a - 1)));
  };

  const lowCount = moves.line.length - 1 - cut;
  return (
    <Modal title="Switch board" onClose={onClose} className="board-switcher">
      <div className="form bs">
        <div className="bs-search">
          <SearchIcon size={16} />
          <input ref={input} autoFocus value={q} placeholder="Type part of a board name…" aria-label="Board name"
            role="combobox" aria-expanded aria-controls="board-switcher-list" aria-activedescendant={shown[active] ? `bs-${shown[active].slug}` : undefined}
            onChange={(e) => { setQ(e.target.value); setActive(0); moves.closeMenu(); }}
            onKeyDown={(e) => {
              // 1…9 with nothing typed yet: switch to that board (the number shown on its row), don't search for the digit.
              const digit = !q && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey ? boardDigit(e.nativeEvent.code) : null;
              if (digit !== null) {
                e.preventDefault();
                const to = digitBoards(ordered)[digit];
                if (to) onPick(to.slug);
                return;
              }
              onArrow(e);
              if (e.key === "Enter") { e.preventDefault(); pick(active); }
            }} />
        </div>
        <div className={`bs-list ${moves.listClass}`} data-board-list="" id="board-switcher-list" role="listbox" aria-label="Boards">
          {shown.length === 0 && <div className="picker-empty">No board matches.</div>}
          {shown.slice(0, mainCount).map((p, i) => row(p, i))}
          {!searching && (low.length > 0 || moves.dragging) && (
            <>
              <button type="button" className="bs-group" {...moves.row(LESS_USED)} aria-expanded={open} onMouseDown={(e) => e.preventDefault()} onClick={toggleGroup}>
                {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                <span>Less used{lowCount > 0 && ` · ${lowCount}`}{!!lowNeed && <span className="bs-group-need"> · {boardNeedLabel(lowNeed)}</span>}</span>
              </button>
              {shown.slice(mainCount).map((p, i) => row(p, mainCount + i))}
            </>
          )}
        </div>
        {moves.said}
        <div className="muted small switcher-foot bs-foot">
          <span><kbd>↑</kbd> <kbd>↓</kbd> pick</span>
          <span><kbd>Enter</kbd> open</span>
          <span><kbd>1…9</kbd> go to that board</span>
          <span><kbd>[</kbd> <kbd>]</kbd> previous / next board anywhere</span>
        </div>
      </div>
    </Modal>
  );
}
