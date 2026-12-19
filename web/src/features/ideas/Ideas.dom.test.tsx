import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test, spyOn, mock } from "bun:test";
import type { IdeaCard, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { IdeasChip } = await import("./IdeasChip");
const { IdeasCard } = await import("./IdeasCard");

const ideas = ["Amber", "Black", "Cyan"].map((title, n) => ({ id: "i" + n, title, why: "", at: "now" }));
for (const single of [false, true]) {
  for (const scenario of ["lost mark", "offline", "lost enqueue reply", "other claimant"]) {
    test(`${single ? "single" : "bulk"} ${scenario} stays verifiable after remount`, async () => {
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      const cards: Record<string, IdeaCard> = {};
      const list = single ? [ideas[1]] : ideas;
      const mark = spyOn(api, "answerIdea").mockImplementation(async (_, __, id, state) => {
        if (state !== "doing") throw Error("unexpected undo");
        const conflict = cards[id] || (scenario === "other claimant" && id === "i1");
        cards[id] = { state: "doing", at: "now" };
        if (conflict) throw Object.assign(Error("claimed"), {status: 409});
        if (scenario === "lost mark" && id === "i1") throw Error("offline");
        return { ideaCards: { ...cards } } as Ticket;
      });
      const queue: string[] = [];
      const chat = spyOn(api, "chat").mockImplementation(async (_, __, text) => {
        if (scenario !== "offline") queue.push(text);
        if (scenario.includes("reply") || scenario === "offline") throw Error("offline");
        return { ideaCards: { ...cards } } as Ticket;
      });
      const opened: string[] = [];
      const chip = (slug: string, current = {}) => act(async () => root.render(
        <IdeasChip slug={slug} ticket={{ id: "D", ideas: list, ideaCards: current }} onOpenTicket={id => opened.push(id)} />
      ));
      const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
      try {
        await chip("alpha");
        await click(".ideas");
        await click(single ? ".primary" : ".idea-check-all");
        if (scenario === "lost mark") {
          if (single) await click(".primary");
          else await click(".idea-check-all");
          expect(mark).toHaveBeenCalledTimes(list.length + 1);
          expect(document.body.textContent).toContain("unconfirmed");
        }
        const skip = scenario === "lost mark" || scenario === "other claimant";
        expect(chat).toHaveBeenCalledTimes(single && skip ? 0 : 1);
        expect(queue.length).toBe(scenario === "offline" || (single && skip) ? 0 : 1);
        if (skip && !single) {
          expect(queue[0]).toContain("Amber");
          expect(queue[0]).toContain("Cyan");
          expect(queue[0]).not.toContain("Black");
        }
        expect(mark.mock.calls.every(c => c[3] === "doing")).toBe(true);
        await chip("alpha", cards);
        await chip("beta");
        await chip("alpha", cards);
        expect(host.textContent).toContain("Verify");
        await click(".ideas");
        expect(document.body.textContent).toContain("Black");
        expect(document.body.textContent).toContain("unconfirmed");
        await click(".idea-verify");
        expect(opened).toEqual(["D"]);
        await act(async () => root.render(<IdeasCard slug="alpha" ticketId="D" ideas={list} cards={cards}/>));
        expect(host.textContent).toContain("unconfirmed");
        expect(host.textContent).not.toContain("is checking");
      } finally {
        await act(async () => root.unmount());
        host.remove();
        mock.restore();
      }
    });
  }
}
