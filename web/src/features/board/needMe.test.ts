import { expect, test } from "bun:test";
import { messageLine, namedCard, needAction, needKind } from "./needMe";

test("review cards say Mark done, never Approve", () => {
  expect(needAction({ status: "review", attention: { kind: "review", label: "Ready" } })).toEqual({ label: "Mark done", done: true });
  expect(needKind({ status: "review", attention: { kind: "review", label: "Ready" } }).text).toBe("Review");
});

test("planning questions answer, failed runs say what went wrong", () => {
  expect(needAction({ status: "planning", attention: { kind: "questions", label: "3 questions" } })).toEqual({ label: "Answer", done: false });
  expect(needKind({ status: "planning", attention: { kind: "questions", label: "3 questions" } })).toEqual({ text: "Questions", tone: "plan" });
  expect(needAction({ status: "in_progress", attention: { kind: "failed", label: "Failed" } }).label).toBe("See why");
  expect(needKind({ status: "in_progress", attention: { kind: "failed", label: "Failed" } })).toEqual({ text: "Failed", tone: "stop" });
  expect(needAction({ status: "in_progress", attention: { kind: "stalled", label: "Quiet" } }).label).toBe("Open");
});

test("a Review card with no wait flag still says Review and Mark done", () => {
  expect(needKind({ status: "review", attention: null }).text).toBe("Review");
  expect(needAction({ status: "review", attention: null })).toEqual({ label: "Mark done", done: true });
});

test("a wait that isn't a question form says Your turn, and the button says what to do", () => {
  for (const label of ["Needs your answer", "Add keys", "Connect a service"]) {
    expect(needKind({ status: "planning", attention: { kind: "questions", label } }).text).toBe("Your turn");
  }
  expect(needAction({ status: "planning", attention: { kind: "questions", label: "Needs your answer" } }).label).toBe("Reply");
  expect(needKind({ status: "in_progress", attention: { kind: "reply", label: "Reply" } })).toEqual({ text: "Your turn", tone: "ask" });
});

test("a message to send says who and what in one line, and Check opens it", () => {
  const card = { state: "waiting" as const, to: "Mei Ling", where: "WhatsApp", text: "Hi Mei Ling,\n\nyour cabinets are ready." };
  const t = { status: "review", attention: { kind: "questions", label: "Send to Mei Ling?" }, sendCards: [{ ...card, state: "sent" as const, to: "Tan" }, card] };
  expect(needKind(t)).toEqual({ text: "Send?", tone: "ask" });
  expect(needAction(t)).toEqual({ label: "Check", done: false });
  expect(messageLine(t)).toBe("To Mei Ling on WhatsApp: Hi Mei Ling, your cabinets are ready.");
  expect(messageLine({ ...t, attention: { kind: "questions", label: "3 questions" } })).toBeNull();
  expect(needKind({ ...t, attention: { kind: "questions", label: "Send 2 messages?" } }).text).toBe("Send?");
  expect(needKind({ ...t, attention: { kind: "questions", label: "A message was not sent" } }).text).toBe("Not sent");
  expect(needKind({ ...t, attention: { kind: "questions", label: "Check if a message went out" } }).text).toBe("Sent?");
});

test("the card a row names: a waiting one, then one that failed, then one with its yes; Check leads to the same one", () => {
  const card = (id: string, state: "waiting" | "failed" | "approved" | "sent") => ({ id, state, to: id, where: "WhatsApp", text: "Hi" });
  const named = (label: string, ...sendCards: ReturnType<typeof card>[]) => {
    const t = { status: "review", attention: { kind: "questions", label }, sendCards };
    const c = namedCard(t);
    expect(messageLine(t)).toBe(c && `To ${c.id} on WhatsApp: Hi`);
    return c?.id ?? null;
  };
  expect(named("A message was not sent", card("Ann", "approved"), card("Ben", "failed"))).toBe("Ben");
  expect(named("Send to Cat?", card("Ann", "approved"), card("Ben", "failed"), card("Cat", "waiting"), card("Dan", "waiting"))).toBe("Cat");
  expect(named("Check if a message went out", card("Ann", "sent"), card("Ben", "approved"))).toBe("Ben");
  // Something else asks first: no card is named.
  expect(named("Answer 1 question", card("Cat", "waiting"))).toBeNull();
});

test("a stopped ticket says Stopped, not Review, and keeps Mark done", () => {
  const review = { kind: "review", label: "Ready for review" };
  for (const t of [{ status: "review", outcome: "stopped", attention: review }, { status: "review", outcome: "stopped", attention: null }]) {
    expect(needKind(t)).toEqual({ text: "Stopped", tone: "stop" });
    expect(needAction(t)).toEqual({ label: "Mark done", done: true });
  }
  expect(needKind({ status: "planning", outcome: "stopped" }).text).toBe("Stopped");
  // One that asks something says that, and Done means accepted.
  expect(needKind({ status: "review", outcome: "stopped", attention: { kind: "questions", label: "3 questions" } }).text).toBe("Questions");
  expect(needKind({ status: "planning", outcome: "stopped", attention: { kind: "reply", label: "Reply" } }).text).toBe("Your turn");
  expect(needKind({ status: "done", outcome: "stopped" }).text).not.toBe("Stopped");
  expect(needKind({ status: "review", outcome: "done", attention: review }).text).toBe("Review");
});

test("a person who waits on a shared ticket: their name, and Open", () => {
  const t = { status: "in_progress", attention: { kind: "share", label: "Maya waits" } };
  expect(needKind(t)).toEqual({ text: "Maya waits", tone: "ask" });
  expect(needAction(t)).toEqual({ label: "Open", done: false });
});

test("a written plan that waits for a word says Plan ready and leads to it; any other reply stays Your turn", () => {
  const reply = { kind: "reply", label: "Reply" };
  const plan = { status: "planning", attention: reply, cardWrite: { uuid: "p2", before: { title: "Bags", body: "" } }, session: { pendingProposalId: "p2" } };
  expect(needKind(plan)).toEqual({ text: "Plan ready", tone: "plan" });
  expect(needAction(plan)).toEqual({ label: "See plan", done: false });
  const place = { attention: reply, planReady: true };
  expect(needKind(place)).toEqual(needKind(plan));
  expect(needAction(place)).toEqual(needAction(plan));
  const others = [
    { ...plan, cardWrite: null },
    { ...plan, session: null },
    // His message after the plan: no plan waits any more.
    { ...plan, session: { pendingProposalId: undefined } },
    // Undone, or a newer plan that isn't written.
    { ...plan, cardWrite: { undone: "p2" } },
    { ...plan, session: { pendingProposalId: "p3" } },
    { ...plan, cardWrite: { uuid: "p2" } },
  ];
  for (const t of others) {
    expect(needKind(t)).toEqual({ text: "Your turn", tone: "plan" });
    expect(needAction(t).label).toBe("Reply");
  }
  expect(needKind({ ...plan, attention: { kind: "questions", label: "3 questions" } }).text).toBe("Questions");
  expect(needAction({ ...plan, status: "review", attention: { kind: "review", label: "Ready" } }).label).toBe("Mark done");
});

test("all six proposal actions fit on the card", () => {
  for (const label of ["Review proposal", "Review proposed teammate", "Review proposed squad", "Review proposed automation", "Confirm deleting a schedule", "Review a suggestion for your alerts"]) {
    expect(needAction({ attention: { kind: "proposal", label } })).toEqual({ label: "Review", done: false });
  }
});
