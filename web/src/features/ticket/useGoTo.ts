import { api, type Ticket } from "../../lib/api";
import { type DrawerTab } from "../../app/keynav";
import { CHECK, pickAsk, type AttentionGoal } from "../board/attentionGoal";
import { namedCard } from "../board/needMe";
import { askCard } from "../chat/sendCards";
import { requestChatJump } from "../chatsearch/chatJump";
import { isTouch } from "../../lib/sheet";
import type { RefObject } from "react";

/** The ticket panel's "Your turn" jump: opens the tab the ticket waits in and highlights what to act on (moved from TicketDrawer.tsx). */
export function useGoTo({ goal, openTab, panelRef, phone, slug, tabs, ticket, tickets, whereShown }: {
  goal: AttentionGoal | null;
  openTab: (t: DrawerTab) => void;
  panelRef: RefObject<HTMLElement>;
  phone: boolean;
  slug: string;
  tabs: DrawerTab[];
  ticket: Ticket;
  tickets: Ticket[];
  whereShown: boolean;
}) {
  // Opens the tab the ticket waits in, scrolls to the form, card or message to act on and highlights it for a moment.
  // The chat may still be loading: it looks again on each frame for up to 3 seconds.
  // A blocked ticket ("See what Claude needs") lands on Claude's latest reply that asks something; when none of the
  // recent ones does, on the feature status's "Waiting on you" line in the Tasks tab; else on the last reply.
  // opening: a button on the board or in the Inbox opened the ticket here. The keyboard then stands on the thing itself,
  // not on a button in it that he hasn't looked at yet.
  const go = (opening: boolean) => {
    if (!goal) return;
    openTab(goal.tab);
    // A task that failed or asks: its own panel over this chat (Chat.tsx takes the jump).
    if (goal.task && tickets.some((t) => t.id === goal.task)) {
      return requestChatJump({ board: slug, ticket: goal.task, openIn: ticket.id, uuid: null, query: "" });
    }
    // The chat takes these there itself: it knows the box or the card, and loads back to a box that isn't loaded.
    if (goal.box) return askCard({ board: slug, ticket: ticket.id, card: null, box: goal.box, edit: false, focus: !phone && !isTouch() });
    const card = namedCard(ticket);
    if (card) return askCard({ board: slug, ticket: ticket.id, card: card.id, edit: false });
    // The same for a proposal, of a ticket or a teammate, and for a person's message: Enter on its first button would
    // start work, save it or send it.
    const onItself = opening || goal.button === CHECK || ticket.attention?.kind === "proposal" || ticket.attention?.kind === "share";
    let until = performance.now() + 3000;
    const main = () => panelRef.current?.querySelector(".panel-main");
    const newest = (sels: string[]) => {
      for (const sel of sels) {
        const all = main()?.querySelectorAll<HTMLElement>(sel);
        if (all?.length) return all[all.length - 1];
      }
      return null;
    };
    const flash = (el: HTMLElement) => {
      el.classList.remove("attn-flash");
      void el.offsetWidth; // restart the highlight when pressed again
      el.classList.add("attn-flash"); // first: its scroll margin keeps the ring in view
      const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
      // The keyboard lands in the form too: its first field or button (or the box itself). The message box's first
      // button is its +, so there the text field goes first, except where it would open the on-screen keyboard.
      const box = el.matches(".composer") && !phone && !isTouch() ? el.querySelector<HTMLElement>("textarea:not(:disabled)") : null;
      const field = onItself ? null : box ?? el.querySelector<HTMLElement>("input:not([type=hidden]):not(:disabled), textarea:not(:disabled), select, button:not(:disabled)");
      if (field) field.focus({ preventScroll: true });
      else {
        if (!el.hasAttribute("tabindex")) el.tabIndex = -1;
        el.focus({ preventScroll: true });
      }
      setTimeout(() => el.classList.remove("attn-flash"), 2200);
    };
    // Waits for the target to render (the chat or Tasks tab may still be loading), then flashes it.
    const land = (find: () => HTMLElement | null | "handled" | Promise<HTMLElement | null | "handled">) => {
      const step = async () => {
        const el = await find();
        if (el === "handled") return;
        if (el) {
          flash(el);
          // The Tasks tab draws a plan's reason in another place when the status comes after the older panel: along with it.
          if (goal.tab === "family") keepWith(el, find);
          return;
        }
        // A Tasks tab that still waits for the feature's status draws nothing yet: the time to look starts after it.
        if (main()?.querySelector(".family-tab[aria-busy]")) until = performance.now() + 3000;
        if (performance.now() < until) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };
    const keepWith = (el: HTMLElement, find: Parameters<typeof land>[0]) => {
      if (performance.now() >= until) return;
      if (el.isConnected) requestAnimationFrame(() => keepWith(el, find));
      else land(find);
    };
    if (goal.find !== "ask") return land(() => newest(goal.targets));
    let statusAsk: Promise<string | undefined> | undefined; // fetched once per press
    land(async () => {
      // Only the chat's newest items: Claude's replies and the user's messages, newest last (bounded for long chats).
      const nodes = [...(main()?.querySelectorAll<HTMLElement>(".reply-text:not(.writing), .conv-msg.user") ?? [])].slice(-40);
      if (!nodes.length) return null;
      const items = nodes.map((n) => {
        if (n.matches(".conv-msg.user")) return { user: true as const };
        const words = n.cloneNode(true) as HTMLElement;
        words.querySelectorAll("pre, code").forEach((c) => c.remove());
        return { text: words.textContent ?? "", bold: [...n.querySelectorAll("strong, b")].map((b) => b.textContent ?? "") };
      });
      const i = pickAsk(items);
      if (i >= 0) return nodes[i];
      const fallback = newest(goal.targets);
      // Nothing recent asks: the feature status's saved "Waiting on you" line, in the Tasks tab, says what to do.
      if (whereShown && tabs.includes("family")) {
        statusAsk ??= api.featureStatus(slug, ticket.id).then((s) => s.saved?.waiting?.trim(), () => "");
        const waiting = await statusAsk;
        if (waiting) {
          openTab("family");
          land(() => main()?.querySelector<HTMLElement>("[data-attn=waiting]") ?? null);
          return "handled";
        }
      }
      return fallback;
    });
  };
  return { goTo: () => go(false), openAtGoal: () => go(true) };
}
