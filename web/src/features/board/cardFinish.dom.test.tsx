// The moment after a run ends: "Finished" only when nothing is asked of the user.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Card } = await import("./Card");

const at = "2026-12-01T00:00:00.000Z";
let n = 0;
/** Draws a card that works, then the same ticket after its run, once per step; what its status says each time. */
function statuses(...after: object[]) {
  const base = { id: `t_${++n}`, title: "Bags", createdAt: at, updatedAt: at, tags: [], needs: [], desk: { who: "claude", state: "idle" }, attention: null };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const draw = (more: object) => flushSync(() => root.render(<Card ticket={{ ...base, ...more } as unknown as Ticket} column="review" need={{ open: () => {} }} />));
  draw({ status: "in_progress", runStartedAt: at, desk: { who: "claude", state: "working" } });
  const got = after.map((a) => {
    draw(a);
    return host.querySelector(".badge.finish, .need-kind")?.textContent?.trim() ?? null;
  });
  root.unmount();
  host.remove();
  return got;
}

test("a run that ends with something for the user shows that, not Finished", () => {
  const waits = (kind: string, label: string) => ({ status: "planning", outcome: "done", attention: { kind, label, since: at } });
  expect(statuses(waits("questions", "Answer 3 questions"))).toEqual(["Questions"]);
  expect(statuses(waits("reply", "Reply"))).toEqual(["Your turn"]);
  expect(statuses(waits("proposal", "Review proposal"))).toEqual(["Proposal"]);
  // What it asks can arrive a moment after the end of the run.
  expect(statuses({ status: "planning", outcome: "done" }, waits("reply", "Reply"))).toEqual(["Finished", "Your turn"]);
});

test("ready for review, failed and stopped runs keep their mark", () => {
  const review = { kind: "review", label: "Ready for review", since: at };
  expect(statuses({ status: "review", outcome: "done", attention: review })).toEqual(["Finished"]);
  expect(statuses({ status: "review", outcome: "failed", attention: { kind: "failed", label: "Run failed", since: at } })).toEqual(["Failed"]);
  expect(statuses({ status: "review", outcome: "needs_input", attention: { kind: "questions", label: "Answer 1 question", since: at } })).toEqual(["Stopped"]);
});
