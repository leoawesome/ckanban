import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from "react";
import { openedAt, shouldPulse, TRY_MISSING } from "../board/cardState";
import type { InboxItem } from "../../lib/api";
import { useLayer } from "../../lib/layers";
import { MenuSheet } from "../../components/MenuSheet";
import { attentionGoal, CHECK } from "../board/attentionGoal";
import { answers, groupInbox, marksDone } from "../board/inboxOrder";
import { useSafeClear } from "../../hooks/useSafeClear";
import { fullTime, waitedFor } from "../../lib/time";
import { shortSnoozes, snoozeEndText, snoozeForever, type SnoozeLength } from "../../lib/snooze";
import { useNow } from "../../hooks/useNow";
import { useMedia, usePhone } from "../../hooks/usePhone";
import { SwipeRow } from "./SwipeRow";
import { MoreIcon } from "../../components/icons";
import { KeyHint } from "../../components/KeyHint";
import { isHeldLine, rowLine, type HelperStatus } from "./helper";
import { alertsMateWords } from "./alertsMateText";
import { HelperStatusLine, NoticeWords } from "../chat/Messages";

/** What the Inbox shows of the helper: its status line, the line per row, the one-time notice. */
export interface InboxHelper {
  status: HelperStatus | null;
  /** The one-time notice is due (`noticeDue` in helper.ts). */
  notice: boolean;
  onShouldHavePinged: (i: InboxItem) => void;
  onNoticeSeen: () => void;
}

/**
 * The line is only the start of a finished ticket's last reply (it named nothing to try): muted, since it asks nothing.
 * The other review lines are routes.rs `ask_of`'s "Try this: …" and TRY_MISSING.
 */
export const saidAsk = (i: InboxItem | undefined) => i?.attention.kind === "review" && !!i.ask && !i.ask.startsWith("Try this: ") && i.ask !== TRY_MISSING;

/** What to try, what the last reply said or why it is blocked or failed: a hint, so at most two lines on a phone (a question gets three). */
export const briefAsk = (i: InboxItem | undefined) => ["review", "blocked", "failed"].includes(i?.attention.kind ?? "");

const keyOf = (i: InboxItem) => `${i.profile}/${i.id}`;
/** Touch screens have no keys to press: tooltips there leave out the "(d)"-style key text. */
export const TOUCH_QUERY = "(pointer: coarse)";

/** Rows of one group drawn at first, and added by each "Show N more" (so a board with hundreds waiting stays light). */
export const PAGE_ROWS = 30;

/** Per group, how many of its rows to draw: the first PAGE_ROWS, then PAGE_ROWS more for each "Show N more". */
export function usePaged() {
  const [n, setN] = useState<Record<string, number>>({});
  return {
    page: <T,>(group: string, list: T[]): T[] => list.slice(0, n[group] ?? PAGE_ROWS),
    more: (group: string) => setN((m) => ({ ...m, [group]: (m[group] ?? PAGE_ROWS) + PAGE_ROWS })),
  };
}

/** The "Show N more" row under a group with more than PAGE_ROWS rows; nothing once all are drawn. */
export function ShowMore({ total, shown, className = "", ...rest }: { total: number; shown: number } & ButtonHTMLAttributes<HTMLButtonElement>) {
  if (shown >= total) return null;
  return (
    <button type="button" className={`show-more-row ${className}`} {...rest}>
      Show {Math.min(PAGE_ROWS, total - shown)} more <span className="muted">· {total - shown} left</span>
    </button>
  );
}

type RowAction = { label: string; title?: string; sub?: string; sep?: boolean; run: () => void };

/**
 * The ⋯ next to a row's one button: the row's other actions (Snooze, ...) in a small menu, a bottom sheet on a phone.
 * Shown where there is no hover to reveal them (the Inbox on touch screens). `actions` is asked for when the menu is
 * drawn: a label can name a time of day.
 */
export function RowMore({ label, actions }: { label: string; actions: () => RowAction[] }) {
  const [open, setOpen] = useState(false);
  // Opens upward when the list (or the window) has no room for it below, e.g. on the last row.
  const [up, setUp] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayer(() => setOpen(false), { active: open });
  useLayoutEffect(() => {
    if (!open) return setUp(false);
    const m = menu.current;
    if (!m || m.closest(".menu-sheet")) return;
    let limit = window.innerHeight;
    for (let p = m.parentElement; p; p = p.parentElement) {
      if (/(auto|scroll|hidden)/.test(getComputedStyle(p).overflowY)) { limit = Math.min(limit, p.getBoundingClientRect().bottom); break; }
    }
    const r = m.getBoundingClientRect();
    if (r.bottom > limit && root.current && root.current.getBoundingClientRect().top - r.height > 0) setUp(true);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  return (
    <span className="row-more" ref={root}>
      <button className="btn ghost row-more-btn" tabIndex={-1} aria-haspopup="menu" aria-expanded={open} aria-label={`More for ${label}`}
        onClick={() => setOpen((v) => !v)}>
        <MoreIcon size={16} />
      </button>
      {open && (
        <MenuSheet onClose={() => setOpen(false)}>
          <div className={`inbox-menu row-more-menu${up ? " up" : ""}`} role="menu" ref={menu}>
            {actions().map((a) => (
              <Fragment key={a.label}>
                {a.sep && <div className="menu-sep" role="separator" />}
                <button className="menu-item" title={a.title} onClick={() => { setOpen(false); a.run(); }}>
                  <span className="menu-label">{a.label}{a.sub && <small className="menu-sub">{a.sub}</small>}</span>
                </button>
              </Fragment>
            ))}
          </div>
        </MenuSheet>
      )}
    </span>
  );
}

/** Something didn't load: what, with Retry (`retrying`: it is being asked again). */
export function LoadNotice({ retrying, onRetry, children, ...rest }: { retrying: boolean; onRetry: () => void } & Pick<ButtonHTMLAttributes<HTMLButtonElement>, "role" | "children">) {
  return (
    <div className="inbox-notice small">
      <span role="status">{retrying ? "Retrying…" : children}</span>
      <button type="button" className="btn" {...rest} aria-disabled={retrying} onClick={onRetry}>Retry</button>
    </div>
  );
}

/** What the Inbox list needs: the entries and what each action does. */
export interface InboxProps {
  inboxState: "loading" | "ready" | "failed" | "retrying";
  retryInbox: () => void;
  items: InboxItem[];
  snoozed?: InboxItem[];
  onPick: (i: InboxItem) => void;
  /** The Answer button: opens the ticket to write in it (missing: like onPick). */
  onAnswer?: (i: InboxItem) => void;
  onMarkDone: (i: InboxItem) => void;
  /** len: how long (Snooze and the s key: a day). */
  onSnooze: (i: InboxItem, on: boolean, len?: SnoozeLength) => void;
  onSnoozeAll: (list: InboxItem[]) => void;
  /** Tracking only: keep the ticket on the board and stop asking until the user turns it off. */
  onTrack?: (i: InboxItem) => void;
  helper?: InboxHelper;
}

/**
 * Top-bar "N need you" across every board (desktop): the pill and its popover, which holds InboxList. I on the board
 * opens it with the first entry focused (App.tsx, through openRequest). Phones show InboxList on the Inbox tab instead
 * (InboxPage.tsx).
 */
export function Inbox({ items, snoozed = [], openRequest, ...rest }: InboxProps & { openRequest?: number }) {
  const [open, setOpen] = useState(false);
  // Set by I and ⌘K "Open inbox": the list focuses its first entry once on screen. 0 while a plain click opened it.
  const [focusReq, setFocusReq] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); setFocusReq(0); };
  useLayer(() => {
    close();
    pill.current?.focus();
  }, { active: open });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    if (!openRequest) return;
    setFocusReq(openRequest);
    setOpen(true);
  }, [openRequest]);

  // The last entry went (done, snoozed or answered elsewhere): close, or the menu's layer would stay stacked.
  // With the helper on the pill stays: the empty Inbox shows its status line.
  const empty = !items.length && !snoozed.length && !rest.helper?.status?.on;
  useEffect(() => {
    if (empty) close();
  }, [empty]);

  const now = useNow();
  if (empty) return null;
  // The pill pulses only while something new and urgent waits (cardState.ts).
  const fresh = items.some((i) => shouldPulse(i.attention, now, openedAt(i.id)));
  return (
    <div className="inbox" ref={root}>
      <button ref={pill} className="inbox-pill" aria-haspopup="menu" aria-expanded={open} onClick={() => (open ? close() : setOpen(true))}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setFocusReq(Date.now());
            setOpen(true);
          }
        }}
        title={"Tickets on any board where a teammate is waiting on you (I)"} aria-keyshortcuts="I">
        {items.length ? <><span className={`yt-dot ${fresh ? "pulse" : ""}`} aria-hidden /> {items.length} need you</>
          : snoozed.length ? <>{snoozed.length} snoozed</> : <span className="muted">Inbox</span>}
        <KeyHint keys="I" />
      </button>
      {open && (
        <MenuSheet onClose={close}>
          <InboxList items={items} snoozed={snoozed} {...rest} onClose={close} focusRequest={focusReq} />
        </MenuSheet>
      )}
    </div>
  );
}

/**
 * The Inbox's entries in two groups: what Claude is waiting on (questions, blocked, ...) then what is ready to check
 * (review, reply), each newest first: the title, what the last reply asks (`ask`), then one grey line "Ready for
 * review · 10m · Told your phone 0:56" (red only for failed, blocked and urgent). On a computer the buttons are at the
 * row's right, on a phone below. Items
 * waiting over a week fold into "Older" with Snooze all. Each entry shows one button (an outlined Mark done for review,
 * else a filled Answer/Open, as on the board); its other actions appear on hover or focus, or behind ⋯ on a touch screen. On a touch screen a row also
 * swipes: right marks done, left snoozes for a day (SwipeRow.tsx). A cleared row shrinks away and clicks pause briefly,
 * so the next row's button can't be hit by mistake. Snoozed ones sit in a collapsed section with time left and Unsnooze.
 * ↑↓ move, Enter opens, d marks done, s snoozes (or unsnoozes; on the Older row: snoozes them all), Esc closes.
 * Drawn in the desktop popover (onClose closes it) and on the phone's Inbox tab (`page`).
 */
export function InboxList({ inboxState, retryInbox, items, snoozed = [], onPick, onAnswer = onPick, onMarkDone, onSnooze, onSnoozeAll, onTrack, helper, onClose, focusRequest, page: onPage, emptyText = "Nothing needs you right now.", alertsFailed }: InboxProps & {
  onClose?: () => void;
  /** Non-zero: focus the first entry once it is on screen (a frame later can still be too early). */
  focusRequest?: number;
  /** The phone's Inbox tab: no helper status block (the tab shows its own), and no "Tab closes". */
  page?: boolean;
  /** Said when nothing is listed (the Inbox page: urgent cards above it still wait). */
  emptyText?: string;
  /** The urgent alerts failed to load too: one line says both, and its Retry loads both. */
  alertsFailed?: boolean;
}) {
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [showOlder, setShowOlder] = useState(false);
  const { page, more } = usePaged();
  const { clear, busy, leaving } = useSafeClear();
  const menu = useRef<HTMLDivElement>(null);

  const focusFirst = useRef(false);
  useEffect(() => {
    if (focusRequest) focusFirst.current = true;
  }, [focusRequest]);
  useEffect(() => {
    if (!focusFirst.current || !entries().length) return;
    focusFirst.current = false;
    focusAt(0);
  });

  const entries = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
  const focusAt = (i: number) => {
    const list = entries();
    if (list.length) list[(i + list.length) % list.length].focus();
  };
  const onMenuKey = (e: React.KeyboardEvent) => {
    const list = entries();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") { e.preventDefault(); focusAt(at + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); focusAt(at < 0 ? -1 : at - 1); }
    else if (e.key === "Home") { e.preventDefault(); focusAt(0); }
    else if (e.key === "End") { e.preventDefault(); focusAt(-1); }
    else if (e.key === "Tab") onClose?.();
    else if ((e.key.toLowerCase() === "d" || e.key.toLowerCase() === "s") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // Held down, it clears one row: the keyboard is on the next one by then.
      if (e.repeat) return e.preventDefault();
      // s on the "Older · N" row: Snooze all, like its button.
      if (list[at]?.dataset.older !== undefined) {
        if (e.key.toLowerCase() !== "s") return;
        e.preventDefault();
        const older = groupInbox(items, Date.now()).older;
        if (older.length && !busy()) {
          onSnoozeAll(older);
          requestAnimationFrame(() => focusAt(Math.min(at, entries().length - 1)));
        }
        return;
      }
      const key = list[at]?.dataset.entry;
      const i = key && [...items, ...snoozed].find((x) => keyOf(x) === key);
      if (!i) return;
      e.preventDefault();
      const done = e.key.toLowerCase() === "d";
      clear(keyOf(i), () => {
        if (done) onMarkDone(i);
        else onSnooze(i, !i.snoozedUntil);
        // The next entry moves up into this place.
        requestAnimationFrame(() => focusAt(Math.min(at, entries().length - 1)));
      });
    }
  };

  const now = useNow();
  const touch = useMedia(TOUCH_QUERY);
  const phone = usePhone();
  /** Tooltip text, without its key part on a touch screen. */
  const tip = (text: string, keys: string) => (touch ? text : `${text} ${keys}`);
  const several = new Set([...items, ...snoozed].map((i) => i.profile)).size > 1;
  const groups = groupInbox(items, now);
  const later = [...snoozed].sort((a, b) => a.snoozedUntil!.localeCompare(b.snoozedUntil!));
  const pick = (i: InboxItem, go = onPick) => {
    if (busy()) return;
    onClose?.();
    go(i);
  };
  // "Show N more" is one more row for ↑↓; after it the focus lands on the first row it added.
  const moreRow = (group: string, list: InboxItem[]) => (
    <ShowMore key={`more-${group}`} role="menuitem" total={list.length} shown={page(group, list).length}
      onClick={(e) => {
        const at = entries().indexOf(e.currentTarget);
        more(group);
        requestAnimationFrame(() => focusAt(at));
      }} />
  );
  const row = (i: InboxItem) => {
    const key = keyOf(i);
    const done = () => clear(key, () => onMarkDone(i));
    const snooze = () => clear(key, () => onSnooze(i, true));
    const open = { label: attentionGoal(i.attention)?.button === CHECK ? CHECK : answers(i) ? "Answer" : "Open", title: tip("Open the ticket", "(Enter)"), run: () => pick(i, answers(i) ? onAnswer : onPick) };
    const markDone = { label: "Mark done", title: tip("Move it to Done", "(d)"), run: done };
    const snoozeIt = { label: "Snooze", title: tip("Hide it from the Inbox and counts for a day, or until something changes", "(s)"), run: snooze };
    const short = () => shortSnoozes().map((s) => ({ label: s.label, title: s.title, run: () => clear(key, () => onSnooze(i, true, s.len)) }));
    const longer = [
      { label: "Snooze for a week", title: "Hide it for a week, or until something changes", run: () => clear(key, () => onSnooze(i, true, "week")) },
      { label: "Snooze until I unsnooze", title: "Hide it until you unsnooze it, or until something changes", run: () => clear(key, () => onSnooze(i, true, "forever")) },
    ];
    const track = onTrack ? [{ label: "Tracking only", sub: "Keep it on the board, stop asking until I turn it off", sep: true, title: "Tracking only: it stays on the board and never asks for you; follow-ups still come", run: () => clear(key, () => onTrack(i)) }] : [];
    const primary = marksDone(i) ? markDone : open;
    const line = helper?.status?.on ? helper.status.lines[key] : undefined;
    const pinged = { label: "Should have pinged me", title: `Tell ${alertsMateWords(helper?.status?.by).who} you wanted to hear about this sooner`, run: () => helper?.onShouldHavePinged(i) };
    const said = rowLine(line, [i.attention.label, i.ask]);
    const others = marksDone(i) ? [] : [markDone];
    const rest = [...longer, ...(isHeldLine(line) ? [pinged] : []), ...track];
    return (
      <div key={key} className={`inbox-entry${leaving(key) ? " leaving" : ""}`}>
        <div className="inbox-entry-in">
          {/* Phones and other touch screens (where ⋯ shows): swipe right marks done, left snoozes for a day
              (SwipeRow.tsx); the buttons and ⋯ stay. Computers keep the hover buttons. */}
          <SwipeRow on={touch || phone} allowed={{ done: true, snooze: true }}
            onAction={(a) => (a === "done" ? clear(key, () => onMarkDone(i)) : clear(key, () => onSnooze(i, true)))}>
            <button role="menuitem" data-entry={key} className="inbox-item" onClick={() => pick(i)}
              title={touch ? undefined : `Enter ${answers(i) ? "answers" : "opens"} · d marks done · s snoozes for a day`}>
              <span className="inbox-title">{i.title}</span>
              {i.ask && <span className={`inbox-ask${briefAsk(i) ? " brief" : ""}${saidAsk(i) ? " said" : ""}`} title={i.ask}>{i.ask}</span>}
              <span className={`inbox-why att-${i.attention.kind}`}>
                {i.attention.label} · <time dateTime={i.attention.since} title={`Waiting since ${fullTime(i.attention.since)}`}>{waitedFor(i.attention.since, now)}</time>
                {several && <> · {i.profileName}</>}
                {said && <> · <span className={line!.startsWith("Urgent") ? "inbox-told" : undefined}>{said}</span></>}
              </span>
            </button>
            <span className="inbox-actions">
              <button className={`btn small${primary === markDone ? "" : " primary"}`} tabIndex={-1} onClick={primary.run} title={primary.title}>{primary.label}</button>
              <span className="inbox-secondary">
                {[...others, snoozeIt].map((a) => <button key={a.label} className="btn small ghost" tabIndex={-1} onClick={a.run} title={a.title}>{a.label}</button>)}
                <RowMore label={i.title} actions={() => [...short(), ...rest]} />
              </span>
              <RowMore label={i.title} actions={() => [...others, ...short(), { ...snoozeIt, label: "Snooze for a day" }, ...rest]} />
            </span>
          </SwipeRow>
        </div>
      </div>
    );
  };

  return (
          <div className={`inbox-menu${onPage ? " inbox-page-list" : ""}`} role="menu" aria-label="Tickets that need you" ref={menu} onKeyDown={onMenuKey}>
            {helper && !onPage && (
              <div className="inbox-helper">
                {helper.status && helper.notice && (
                  <div className="inbox-notice small">
                    <NoticeWords status={helper.status} />
                    <button className="btn small ghost" onClick={helper.onNoticeSeen}>Got it</button>
                  </div>
                )}
                <HelperStatusLine status={helper.status} reach={false} compact bare={inboxState !== "ready"} total={items.length} />
              </div>
            )}
            {inboxState === "loading" && <p className="inbox-empty muted small" role="status">Loading tickets…</p>}
            {(inboxState === "failed" || inboxState === "retrying") && (
              <LoadNotice role="menuitem" retrying={inboxState === "retrying"} onRetry={retryInbox}>
                {`Couldn’t ${items.length || snoozed.length ? "refresh" : "load"} tickets${alertsFailed ? " or urgent alerts" : ""}.${items.length || snoozed.length ? " Showing the last results." : ""}`}
              </LoadNotice>
            )}
            {inboxState === "ready" && !items.length && <p className="inbox-empty muted small" role="status">{emptyText}</p>}
            {groups.waiting.length > 0 && <div className="inbox-board" role="presentation">Waiting on you · {groups.waiting.length}</div>}
            {page("waiting", groups.waiting).map(row)}
            {moreRow("waiting", groups.waiting)}
            {groups.check.length > 0 && <div className="inbox-board" role="presentation">Ready to check · {groups.check.length}</div>}
            {page("check", groups.check).map(row)}
            {moreRow("check", groups.check)}
            {groups.older.length > 0 && (
              <>
                <div className="inbox-older-head">
                  <button role="menuitem" data-older className="inbox-board inbox-snoozed-toggle" aria-expanded={showOlder} onClick={() => setShowOlder((v) => !v)}
                    title={touch ? "Waiting for more than a week" : "Waiting for more than a week · s snoozes them all for a day"}>
                    {showOlder ? "▾" : "▸"} Older · {groups.older.length}
                  </button>
                  <button className="btn small ghost" tabIndex={-1} onClick={() => { if (!busy()) onSnoozeAll(groups.older); }}
                    title={tip("Hide every item waiting more than a week for a day", "(s on the Older row)")}>Snooze all</button>
                </div>
                {showOlder && <>{page("older", groups.older).map(row)}{moreRow("older", groups.older)}</>}
              </>
            )}
            {later.length > 0 && (
              <>
                <button role="menuitem" className="inbox-board inbox-snoozed-toggle" aria-expanded={showSnoozed} onClick={() => setShowSnoozed((v) => !v)}>
                  {showSnoozed ? "▾" : "▸"} Snoozed · {later.length}
                </button>
                {showSnoozed && page("snoozed", later).map((i) => (
                  <div key={keyOf(i)} className={`inbox-entry snoozed${leaving(keyOf(i)) ? " leaving" : ""}`}><div className="inbox-entry-in">
                    <button role="menuitem" data-entry={keyOf(i)} className="inbox-item" onClick={() => pick(i)} title={touch ? undefined : "Enter opens · s unsnoozes · d marks done"}>
                      <span className="inbox-title">{i.title}</span>
                      <span className="inbox-why">
                        {i.attention.label} · <time dateTime={i.snoozedUntil} title={snoozeForever(i.snoozedUntil) ? "Snoozed until you unsnooze it, or until something changes" : `Snoozed until ${fullTime(i.snoozedUntil!)}`}>{snoozeEndText(i.snoozedUntil!, now)}</time>
                        {several && <> · {i.profileName}</>}
                      </span>
                    </button>
                    <span className="inbox-actions">
                      <button className="btn small ghost" tabIndex={-1} onClick={() => clear(keyOf(i), () => onSnooze(i, false))} title={tip("Back in the Inbox now", "(s)")}>Unsnooze</button>
                    </span>
                  </div></div>
                ))}
                {showSnoozed && moreRow("snoozed", later)}
              </>
            )}
          </div>
  );
}
