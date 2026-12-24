// The Tasks tab's "Sub-features" rows: a part stopped by hand says "Stopped", as its own card does.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { FeatureStatus, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { StatusBlock } = await import("./StatusBlock");

const at = "2026-12-24T01:00:00.000Z";
const main = { id: "t_main", title: "Order page", status: "review", main: true, createdAt: at, updatedAt: at } as Ticket;
const sub = (id: string, outcome: string) => ({ id, title: id, status: "review", outcome, main: true, partOf: "t_main", createdAt: at, updatedAt: at }) as Ticket;
const none = { counts: {}, total: 0 };
const status = { saved: null, facts: { needsYou: [], broken: [], groups: [], loose: none, rounds: [], prs: [],
  subFeatures: ["stopped", "ready", "unloaded"].map((id) => ({ id, title: id, state: "in_review" })) } } as unknown as FeatureStatus;

test("a stopped sub-feature says Stopped, a finished or unloaded one Ready for review", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(<StatusBlock slug="s" ticket={main} tickets={[main, sub("stopped", "stopped"), sub("ready", "done")]} status={status} onChanged={() => {}} onOpenTicket={() => {}} />));
  expect([...host.querySelectorAll(".tstat-row .ws-lines > span")].map((r) => r.textContent))
    .toEqual(["stopped · Stopped", "ready · Ready for review", "unloaded · Ready for review"]);
  root.unmount();
});
