import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Card } = await import("./Card");

const said = "I found two logos, the round one and the one with the wheat.\n\n**Which one should go on the bags?**\n\nThe round one is easier to print.";
/** What the pointer over that line says. */
let hover = "";
/** The class and text of the card's line about its last message. */
function line(kind: string, label: string, text = said, more: object = {}) {
  const ticket = { id: "t_1", title: "Bags", status: "review", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", tags: [], needs: [],
    attention: { kind, label, since: "2026-12-01T00:00:00.000Z" }, session: { lastMessage: { role: "assistant", text, at: "2026-12-01T00:00:00.000Z" }, openQuestions: 0 }, ...more } as unknown as Ticket;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(<Card ticket={ticket} column="review" />));
  const at = host.querySelector<HTMLElement>(".card-last, .card-note, .card-try");
  const got = at?.textContent ?? null;
  hover = at?.title ?? "";
  root.unmount();
  host.remove();
  return got;
}

test("a new reply or a question asked in words shows the bold ask of the last reply", () => {
  expect(line("reply", "New reply", said, { status: "planning" })).toEndWith("Which one should go on the bags?");
  expect(line("reply", "New reply", said, { status: "planning" })).not.toContain("two logos");
  expect(line("questions", "Needs your answer")).not.toContain("two logos");
});

test("nothing bold to show, or another wait: the card's line stays as it was", () => {
  expect(line("reply", "New reply", "I found two logos. Which one?", { status: "planning" })).toContain("I found two logos. Which one?");
  expect(line("review", "Ready for review")).toContain("I found two logos");
  expect(line("blocked", "Blocked")).not.toBe("Which one should go on the bags?");
  const send = { sendCards: [{ state: "waiting", to: "Mei Ling", where: "WhatsApp", text: "Hi Mei Ling" }] };
  expect(line("questions", "Send to Mei Ling?", said, send)).toBe("To Mei Ling on WhatsApp: Hi Mei Ling");
  expect(line("questions", "Answer 1 question", said, { session: { lastMessage: { role: "assistant", text: said, at: "" }, openForm: [{ question: "Which colour?" }] } })).toBe("Which colour?");
  expect(line("review", "Ready for review", said, { tryIt: { text: "Open the page", at: "" } })).toBe("Try this: Open the page");
});

test("the run's result line shows neither on the card nor under the pointer; a message of nothing else counts as none", () => {
  const result = 'CKANBAN_RESULT: {"status":"done","prUrl":null,"summary":"The plan is ready"}';
  for (const label of ["New reply", "Claude replied"]) {
    expect(line("reply", label, `The plan is ready.\n\n${result}`, { status: "planning" })).toEndWith("The plan is ready.");
    expect(hover).toBe("The plan is ready.");
  }
  expect(line("reply", "New reply", result, { status: "planning" })).toBeNull();
  expect(line("reply", "New reply", result, { status: "planning", attention: undefined, runNote: "Plan drawn" })).toBe("Plan drawn");
  // The user's own words stay whole.
  const own = { session: { lastMessage: { role: "user", text: `What is ${result}`, at: "" }, openQuestions: 0 } };
  expect(line("reply", "New reply", "", own)).toContain("CKANBANRESULT");
});
