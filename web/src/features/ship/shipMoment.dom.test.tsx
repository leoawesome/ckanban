import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";
import { until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Toaster } = await import("../../components/toast");
const { ShipMoment } = await import("./ShipMoment");
const { emitShip, shipChanges } = await import("./shipEvents");
const { markLeaving, snapLeaving } = await import("./shipFx");

test("a ticket whose run the user stopped is moved to Done, not shipped: the note and the stamp on its card", async () => {
  const tickets = [{ id: "t_1", title: "Bags", outcome: "stopped" }, { id: "t_2", title: "Lamps", outcome: "done" }, { id: "t_3", title: "Wood", outcome: "done" }] as unknown as Ticket[];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(<><ShipMoment board="b" tickets={tickets} /><Toaster /></>));
  const says = (words: string) => until(() => [...document.querySelectorAll(".toast-text")].some((t) => t.textContent === words));
  // The card as it leaves its column, for the stamp.
  const wrap = document.body.appendChild(document.createElement("div"));
  wrap.innerHTML = '<article class="card">Bags</article>';
  wrap.firstElementChild!.getBoundingClientRect = () => new DOMRect(10, 10, 200, 80);
  markLeaving(["t_1"]);
  snapLeaving("t_1", wrap);
  const moment = (ids: string[], live: boolean) => {
    const cards = tickets.filter((t) => ids.includes(t.id));
    const prev = shipChanges(null, cards.map((t) => ({ ...t, status: "review" as const }))).next;
    emitShip({ board: "b", ...shipChanges(prev, cards.map((t) => ({ ...t, status: "done" as const }))), live });
  };
  moment(["t_1"], true);
  expect(document.querySelector(".ship-stamp")!.textContent).toBe("Done");
  await says("Moved to Done: Bags");
  moment(["t_2"], false);
  await says("Shipped: Lamps");
  moment(["t_1", "t_2"], false);
  await says("Moved 2 tickets to Done");
  moment(["t_2", "t_3"], false);
  await says("Shipped 2 tickets");
  // A feature task failed, but the feature itself has outcome done and its attention is now cleared.
  const feature = { ...tickets[1], main: true, statusAt: "today" };
  const prev = shipChanges(null, [{ ...feature, status: "review", attention: { kind: "failed", since: "today" } }]).next;
  const event = shipChanges(prev, [{ ...feature, status: "done", attention: null }]);
  markLeaving(["t_2"]);
  snapLeaving("t_2", wrap);
  emitShip({ board: "b", ...event, live: true });
  expect([...document.querySelectorAll(".ship-stamp")].at(-1)?.textContent).toBe("Done");
  await says("Moved to Done: Lamps");
  root.unmount();
  host.remove();
});
