import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { TeammatePlace } from "../../lib/api";
import { PlaceRow, type PageActions } from "./TeammatePage";

const row = (over: Partial<TeammatePlace>) => {
  const p: TeammatePlace = { kind: "desk", state: "need", title: "Check access", ticketId: "a", huddleId: null, note: null, step: 2, steps: 3, restsTill: null, ...over };
  const actions = { onOpenTicket() {}, onOpenHuddle() {} } as PageActions;
  return renderToStaticMarkup(<PlaceRow p={p} now={0} actions={actions} />);
};

test("blocked desk shows why to open it and keeps ticket steps", () => {
  const html = row({ attention: { kind: "blocked", label: "Blocked", since: "" } });
  expect(html).toContain("Blocked, step 2 of 3");
  expect(html).toContain(">See why</button>");
});

test("ticket reasons use the board words and actions", () => {
  for (const [kind, label, text, button] of [
    ["questions", "2 questions", "Needs your answer", "Answer"],
    ["questions", "Needs your answer", "Needs your answer", "Reply"],
    ["reply", "New reply", "Your turn", "Reply"],
    ["blocked", "Plan stuck", "Blocked", "Open plan"],
    ["failed", "Run failed", "Failed", "See why"],
    ["questions", "Add keys", "Your turn", "Add keys"],
    ["questions", "Connect a service", "Your turn", "Connect a service"],
    ["questions", "Send to Sam?", "Send?", "Check"],
    ["questions", "Check if a message went out", "Sent?", "Check"],
    ["questions", "A message was not sent", "Not sent", "Check"],
    ["limit", "Limit", "Limit", "Open"],
    ["proposal", "Review proposed teammate", "Proposal", "Review"],
  ] as const) {
    const html = row({ attention: { kind, label, since: "" }, steps: null });
    expect(html).toContain(`<small class="warn">${text}</small>`);
    expect(html).toContain(`>${button}</button>`);
  }
});

test("tasks, seats, special states and older servers", () => {
  for (const [facts, text, button] of [
    [{ kind: "task", outcome: "needs_input" }, "Has a question", "Open"],
    [{ kind: "task", outcome: "failed" }, "Failed", "See why"],
    [{ kind: "task", outcome: "blocked" }, "Blocked", "See why"],
    [{ kind: "meeting", note: "Needs help: no login", steps: 3 }, "Needs help: no login", "Open"],
    [{ kind: "meeting", note: "Ran into a problem", steps: 3 }, "Ran into a problem", "Open"],
    [{ state: "back" }, "Huddle", "Open huddle"],
    [{ state: "pick" }, "Resting. Pick who carries on", "Pick"],
    [{}, "Needs you", "Open"],
  ] as const) {
    const html = row({ steps: null, ...facts });
    expect(html).toContain(`<small class="warn">${text}</small>`);
    expect(html).toContain(`>${button}</button>`);
  }
});

test("stalled work keeps its working dot and row link without an action", () => {
  const label = "Stalled · no output for 12 min";
  const html = row({ state: "working", steps: null, attention: { kind: "stalled", label, since: "" } });
  expect(html).toContain(`<small>${label}</small>`);
  expect(html).toContain("tp-dot working");
  expect(html).toContain("<svg");
  expect(html).not.toContain("btn primary");
});

test("a ready plan opens from the waiting desk", () => {
  const html = row({ attention: { kind: "reply", label: "New reply", since: "" }, planReady: true, steps: null });
  expect(html).toContain('<small class="warn">Plan ready</small>');
  expect(html).toContain(">See plan</button>");
});
