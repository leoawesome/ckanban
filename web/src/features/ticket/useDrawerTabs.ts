import { hashIsTicket, readTabLink, withTabLink } from "./tabLink";
import { parseHash } from "../../app/hash";
import { afterBackSteps } from "../../app/backEntry";
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { HuddleState } from "../huddle/huddle";
import { type Huddle, type Ticket } from "../../lib/api";
import { useTicketDiff } from "../files/Changes";
import { drawerTabs, type DrawerTab } from "../../app/keynav";
import { isFeature, parentLink, runsTasks } from "../family/family";
import { useShareNotices } from "../../lib/share";
import { planPct } from "../../lib/plan";
import type { ProviderId } from "../../lib/models";
import { ticketPlan, usagePlanOf, useTicketUsage } from "../usage/UsagePanel";
import { closeOutput, type FormPreview, openOutput as openOutputState } from "./formPreview";

/** What a ticket's tab strip showed: which of its late tabs, and the numbers on them. */
interface TabStrip { changes: number; huddle: boolean; meeting: Huddle | null; outputs: number; usage: boolean; usagePct: string | null; runs: number }

/** What stays of a strip: its number of changes only once a real list came (null: none yet). */
type SeenStrip = Omit<TabStrip, "changes"> & { changes: number | null };

/** The strip each ticket showed last, while this page is open, so a second open draws its tabs in place at once
 *  instead of moving them as the answers come. The newest STRIPS tickets only. */
const strips = new Map<string, SeenStrip>();
const STRIPS = 200;
function keepStrip(key: string, s: SeenStrip) {
  strips.delete(key);
  strips.set(key, s);
  if (strips.size > STRIPS) strips.delete(strips.keys().next().value!);
}

/** The ticket panel's tabs: which show, the open one, its link, and what they count (moved from TicketDrawer.tsx). */
export function useDrawerTabs({
  ai, children, familySize, huddleState, linked0, setTab, slug, tabPick, ticket, tickets,
}: {
  /** The AI it runs on: whose plan the Usage tab's number is a share of. */
  ai: ProviderId;
  children: Ticket[];
  familySize: number;
  huddleState: HuddleState;
  linked0: { tab: string | null; file: string | null; };
  setTab: Dispatch<SetStateAction<DrawerTab>>;
  slug: string;
  tabPick: DrawerTab;
  ticket: Ticket;
  tickets: Ticket[];
}) {
  // The Family tab (Tasks) exists while the ticket runs tasks (below); Changes once Claude changed files (in a worktree, or in the
  // board's folder itself); Huddle once the ticket has had a huddle (or one is being started); Usage only while open
  // from the cost chip. A tab asked for (a card badge, Start huddle, the chip) shows while it is open.
  const inFolder = !ticket.worktree && !ticket.workdir && !ticket.branch && (ticket.runCount > 0 || !!ticket.sessionStarted || !!ticket.baseSha);
  const diffState = useTicketDiff(slug, ticket);
  // The tabs shown, in order ([ and ] step through them); opening one refreshes what it shows, like a click.
  // The Tasks tab is the ticket that runs tasks (a main ticket or a group); a plain ticket gets it only at the top of
  // its family. A task, or a card linked into a feature, links to its main ticket instead (Part of), so it never shows
  // its parent's family as if it were its own.
  const hasFamily = children.length > 0 || familySize > 1;
  const tasksTab = runsTasks(ticket) ? hasFamily : !ticket.tool && !parentLink(ticket) && hasFamily;
  const stripKey = `${slug}/${ticket.id}`;
  const [last] = useState(() => strips.get(stripKey));
  const huddleAnswered = huddleState.loaded && !huddleState.error;
  const ticketUsage = useTicketUsage(slug, ticket.id);
  const usage = ticketUsage.usage;
  const hasUsage = !!usage?.runs.length;
  const [outputCount, setOutputCount] = useState(last?.outputs ?? 0);
  // Each answer replaces what the last open showed; without changes to load (no copy, no start commit) none ever comes.
  const latest = huddleState.latest;
  const plan = usagePlanOf(ai);
  const pct = usage && plan ? ticketPlan(usage, "fiveHour", plan) : null;
  const seen = last?.changes ?? null;
  const ranSince = ticket.runCount > (last?.runs ?? 0);
  const saved = ticket.changeSize?.files ?? null;
  const strip: TabStrip = {
    // Before the answer: as last seen, or the count the board saved after the run (that one first when it ran since), so
    // the tab doesn't slip in under a finger. Not once the list failed to load: that would leave an empty tab.
    changes: diffState.diff?.files.length
      ?? (ticket.worktree || ticket.baseSha ? (diffState.error ? seen : ranSince ? saved ?? seen : seen ?? saved) ?? 0 : 0),
    huddle: huddleState.list.length > 0 || (!huddleAnswered && !!last?.huddle),
    meeting: latest?.hostTicket === ticket.id ? latest : huddleAnswered ? null : last?.meeting ?? null,
    outputs: outputCount,
    // Before the answer: as last seen, or there when the ticket has had a run since (nearly every run has usage), so the
    // tab doesn't slip in under a finger later.
    usage: usage ? hasUsage : !!last?.usage || ranSince,
    usagePct: usage ? (hasUsage && pct !== null ? planPct(pct) : null) : last?.usagePct ?? null,
    runs: ticket.runCount,
  };
  useEffect(() => keepStrip(stripKey, { ...strip, changes: diffState.diff?.files.length ?? seen }));
  const tabs = drawerTabs({
    family: tasksTab,
    changes: !!(ticket.worktree || inFolder) && (strip.changes > 0 || tabPick === "changes"),
    huddle: strip.huddle || tabPick === "huddle",
    usage: strip.usage || tabPick === "usage",
  });
  const tab = tabs.includes(tabPick) ? tabPick : "chat";
  // The Tasks tab shows the plan's progress (the feature status) for a feature's top ticket, so the sidebar's Plan row steps aside.
  const whereShown = useMemo(() => isFeature(tickets, ticket), [tickets, ticket]);
  const openTab = (t: typeof tabPick) => {
    setFormRequest(0);
    if (t === "changes") diffState.reload();
    else if (t === "outputs") { setOutputFocus(null); setOutputFrom(null); }
    else if (t === "usage") ticketUsage.reload();
    setTab(t);
  };
  useShareNotices(ticket);
  // A file to show when the Outputs tab opens (a mockup clicked in the chat).
  const [outputFocus, setOutputFocus] = useState<string | null>(linked0.file);
  // The questions form the file was previewed from (its Preview link): the reader then goes back to the chat.
  const [outputFrom, setOutputFrom] = useState<FormPreview | null>(null);
  // A stamp the chat scrolls to its open form on (set when a form's preview goes back to the chat).
  const [formRequest, setFormRequest] = useState(() =>
    tab === "chat" && ticket.attention?.kind === "questions" && !ticket.attention.step && ticket.session?.openQuestions ? Date.now() : 0
  );
  useEffect(() => { if (tab !== "outputs") setOutputFrom(null); }, [tab]);
  /** Show a file in the Outputs tab; `form`: previewed from that questions form. */
  const openOutput = (name: string, form: FormPreview | null = null) => {
    const s = openOutputState(name, form);
    setOutputFocus(s.file);
    setOutputFrom(s.form);
    setTab("outputs");
  };
  /** Leaves a reader opened from a form: back to the Chat tab (the reader's own close handles the rest). */
  const backToChat = () => {
    const s = closeOutput({ tab, file: outputFocus, form: outputFrom });
    setOutputFrom(s.form);
    setOutputFocus(s.file);
    if (s.tab === "chat") setFormRequest(Date.now());
    setTab(s.tab as DrawerTab);
  };
  // A mounted reader owns the live selection and any half-written comment.
  const followOutput = useRef<((file: string | null, go: () => void) => void) | null>(null);
  useEffect(() => {
    const sync = () => {
      if (!hashIsTicket(location.hash, ticket.id)) return;
      const next = withTabLink(location.hash, tab, outputFocus);
      if (next !== location.hash) history.replaceState(history.state, "", next);
    };
    sync();
    // A closing reader can land on an entry with an older link.
    let current = true;
    afterBackSteps(() => { if (current) sync(); });
    const here = (hash: string) => {
      const route = parseHash(hash);
      return route.slug === slug && route.ticket === ticket.id;
    };
    const follow = (hash: string) => {
      const target = readTabLink(hash);
      if (!target.tab) return;
      const go = () => {
        setOutputFocus(target.file);
        setOutputFrom(null);
        setFormRequest(0);
        setTab(target.tab as DrawerTab);
      };
      if (followOutput.current) followOutput.current(target.file, go);
      else go();
    };
    // Consume a fragment push before it can cover the phone reader with a second
    // history entry. Back traversals and our replaceState writes belong to the app.
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    let traversal = false;
    const navigate = (event: Event) => {
      const e = event as Event & { navigationType: string; hashChange: boolean; destination: { url: string } };
      traversal = e.navigationType === "traverse";
      if (!e.hashChange || e.navigationType !== "push" || !e.cancelable) return;
      const hash = new URL(e.destination.url).hash;
      if (!here(hash) || (hash.includes("?") && !readTabLink(hash).tab)) return;
      e.preventDefault();
      follow(hash);
    };
    const changed = () => {
      if (!here(location.hash)) return;
      // Resizing can remove a reader entry without changing the selected file.
      if (traversal) return sync();
      const hash = location.hash;
      sync(); // Keep the current address while the discard question is open.
      follow(hash);
    };
    navigation?.addEventListener("navigate", navigate);
    window.addEventListener("hashchange", changed);
    return () => {
      current = false;
      navigation?.removeEventListener("navigate", navigate);
      window.removeEventListener("hashchange", changed);
    };
  }, [slug, ticket.id, tab, outputFocus, setTab]);
  const openQuestions = () => {
    setTab("chat");
    setFormRequest(Date.now());
  };
  return { openQuestions, backToChat, diffState, formRequest, hasUsage, openOutput, openTab, outputFocus, outputFrom, followOutput, setOutputCount, setOutputFocus, strip, tab, tabs, ticketUsage, usage, whereShown };
}
