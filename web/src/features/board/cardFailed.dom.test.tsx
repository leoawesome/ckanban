// A failed ticket's card says why. Only for its own failed run: every other wait keeps its card.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Card } = await import("./Card");

const at = "2026-12-01T00:00:00.000Z";
const RAW = "API Error: 400 {\"type\":\"error\",\"error\":{\"message\":\"bad field\"}}";
function card(more: object) {
  const ticket = { id: "t_1", title: "Bags", status: "review", createdAt: at, updatedAt: at, tags: [], needs: [], outcome: "failed", desk: { who: "claude", state: "need" },
    attention: { kind: "failed", label: "Run failed", since: at }, session: { lastMessage: { role: "assistant", text: "An older reply", at }, openQuestions: 0 }, ...more } as unknown as Ticket;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let opened = 0;
  flushSync(() => root.render(<Card ticket={ticket} column="review" need={{ open: () => opened++ }} />));
  const buttons = [...host.querySelectorAll<HTMLButtonElement>(".card-act")];
  buttons[0]?.click();
  const got = { line: host.querySelector(".card-last, .card-note")?.textContent ?? null, buttons: buttons.map((b) => b.textContent), opened, text: host.textContent! };
  root.unmount();
  host.remove();
  return got;
}

test("the card says the first line of the reason, and its one button opens the ticket", () => {
  const c = card({ error: "boom: something failed\n  at x" });
  expect(c).toMatchObject({ line: "boom: something failed", buttons: ["Open"], opened: 1 });
  expect(c.text).not.toContain("Try again");
  expect(c.text.match(/Failed/g)).toEqual(["Failed"]);
});

test("a raw technical error is one plain sentence", () => {
  expect(card({ error: RAW }).line).toBe("The AI's service refused the request (error 400).");
});

test("a failed task, a limit, a recovery, a corrupt file and a failure without a reason stay as they were", () => {
  const old = "An older reply";
  const step = card({ outcome: "done", main: true, error: null, attention: { kind: "failed", label: "Build: Cart failed: boom", since: at, step: "t_2" } });
  expect(step.buttons).toEqual(["See why"]);
  expect(step.line).toContain(old);
  // A leftover error of its own doesn't make the task's failure its own.
  expect(card({ error: "boom", attention: { kind: "failed", label: "Cart failed: x", since: at, step: "t_2" } }).buttons).toEqual(["See why"]);
  for (const more of [{ error: null }, { error: "No conversation found with session ID: 1", recovery: "session_missing" }, { error: "corrupt ticket file: x" }]) {
    const c = card(more);
    expect(c.buttons).toEqual(["See why"]);
    expect(c.line).toContain(old);
  }
  const limit = card({ outcome: "limit", error: "You've hit your limit", attention: { kind: "limit", label: "Limit hit", since: at } });
  expect(limit.buttons).toEqual(["Open"]);
  expect(limit.line).toContain(old);
});
