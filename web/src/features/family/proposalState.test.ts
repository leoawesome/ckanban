import { describe, expect, test } from "bun:test";
import { cardOffersStart, foldsEarlier, keyActsOnNewest, offersRestore, proposalNote, proposalState, startKeepsText, startedTag } from "./proposalState";

const base = { uuid: "u1", applied: false, started: false, family: false };

describe("proposal card state", () => {
  test("the card that wrote the ticket shows Ticket updated (with Undo); others that match are just applied", () => {
    const w = { uuid: "u1", before: { title: "a", body: "b", important: false } };
    expect(proposalState({ ...base, applied: true, cardWrite: w })).toEqual({ kind: "written" });
    expect(proposalState({ ...base, uuid: "u0", applied: true, cardWrite: w })).toEqual({ kind: "applied" });
    expect(proposalState({ ...base, applied: true, cardWrite: null })).toEqual({ kind: "applied" });
    // Written, then the user edited it (no newer card): no Undo, and Start work keeps their text.
    const changed = proposalState({ ...base, applied: false, cardWrite: w });
    expect(changed).toEqual({ kind: "pending", why: "changed" });
    expect(startKeepsText(changed)).toBe(true);
    // A hand edit wins over a family move.
    expect(proposalState({ ...base, family: true, cardWrite: w })).toEqual({ kind: "pending", why: "changed" });
    expect(proposalState({ ...base, family: true, cardWrite: { skipped: { uuid: "u1", why: "edited" } } })).toEqual({ kind: "pending", why: "edited" });
  });

  test("why a card didn't write: hand edit, family move, Undo", () => {
    expect(proposalState({ ...base, cardWrite: { skipped: { uuid: "u1", why: "edited" } } })).toEqual({ kind: "pending", why: "edited" });
    expect(proposalState({ ...base, family: true })).toEqual({ kind: "pending", why: "family" });
    expect(proposalState({ ...base, cardWrite: { undone: "u1" } })).toEqual({ kind: "pending", why: "undone" });
    expect(proposalNote({ kind: "pending", why: "edited" }, true)).toBe("Not written yet because you changed the ticket yourself. Start work keeps your text.");
  });

  test("a card that found the ticket already saying it, then a hand edit: Start keeps the edit", () => {
    const s = proposalState({ ...base, applied: false, cardWrite: { same: "u1" } });
    expect(s).toEqual({ kind: "pending", why: "edited" });
    expect(startKeepsText(s)).toBe(true);
    expect(proposalState({ ...base, applied: true, cardWrite: { same: "u1" } })).toEqual({ kind: "applied" });
  });

  test("a card that kept the user's own title still counts as written", () => {
    const w = { uuid: "u1", before: {}, keptTitle: true };
    const s = proposalState({ ...base, applied: false, appliedText: true, cardWrite: w });
    expect(s).toEqual({ kind: "written", keptTitle: true });
    expect(proposalNote(s, true)).toBe("Kept your own title. Keep talking to change it, or start when ready.");
    expect(proposalState({ ...base, applied: false, appliedText: false, cardWrite: w })).toEqual({ kind: "pending", why: "changed" });
  });

  test("Restore original shows on the newest written card when an older card wrote over the first text", () => {
    const first = { title: "Mine", body: "my words", important: false };
    const now = { title: "Card 2", body: "card 2" };
    expect(offersRestore("u1", { uuid: "u1", before: first, original: first }, now)).toBe(false);
    expect(offersRestore("u1", { uuid: "u1", before: { ...first, body: "card 1" }, original: first }, now)).toBe(true);
    expect(offersRestore("u0", { uuid: "u1", before: { ...first, body: "card 1" }, original: first }, now)).toBe(false);
    expect(offersRestore("u1", { uuid: "u1", before: { ...first, body: "card 1" } }, now)).toBe(false);
    // After Undo of card 2 (card 1's text is back): Restore stays on card 2, until it ran.
    expect(offersRestore("u2", { undone: "u2", original: first }, { title: "Card 1", body: "card 1" })).toBe(true);
    expect(offersRestore("u2", { undone: "u2", original: first }, first)).toBe(false);
    expect(offersRestore("u2", { undone: "u2", restored: true, original: first }, { title: "Card 1", body: "card 1" })).toBe(false);
    const back = proposalState({ ...base, cardWrite: { undone: "u1", restored: true } });
    expect(back).toEqual({ kind: "pending", why: "restored" });
    expect(startKeepsText(back)).toBe(true);
  });

  test("an earlier plan folds only when a newer one stands below, it isn't in the ticket, and it is no follow-up", () => {
    const c = { state: { kind: "pending", why: null } as const, newest: false, followUp: false, saysText: false };
    expect(foldsEarlier(c)).toBe(true);
    for (const why of ["edited", "changed", "family", "undone", "restored"] as const) expect(foldsEarlier({ ...c, state: { kind: "pending", why } })).toBe(true);
    expect(foldsEarlier({ ...c, newest: true })).toBe(false);
    expect(foldsEarlier({ ...c, followUp: true })).toBe(false);
    expect(foldsEarlier({ ...c, saysText: true })).toBe(false);
    for (const state of [{ kind: "written" }, { kind: "applied" }, { kind: "started", stage: "working" }] as const) expect(foldsEarlier({ ...c, state })).toBe(false);
  });

  test("started wins", () => {
    expect(proposalState({ ...base, applied: true, started: true, cardWrite: { uuid: "u1", before: {} } })).toEqual({ kind: "started", stage: "queued" });
  });

  test("a card stays started through the run and after it ends, also after a reload", () => {
    const wrote = { ...base, applied: true, cardWrite: { uuid: "u1", before: {} }, newest: true };
    // Clicked here: queued until the ticket moves, then working, then the run ended.
    expect(proposalState({ ...wrote, started: true, status: "planning" })).toEqual({ kind: "started", stage: "queued" });
    expect(proposalState({ ...wrote, started: true, status: "in_progress" })).toEqual({ kind: "started", stage: "working" });
    // A fresh mount (no click remembered): the newest card the ticket ran with.
    expect(proposalState({ ...wrote, status: "ready" })).toEqual({ kind: "started", stage: "queued" });
    expect(proposalState({ ...wrote, status: "review" })).toEqual({ kind: "started", stage: "review" });
    expect(proposalState({ ...wrote, status: "done" })).toEqual({ kind: "started", stage: "done" });
    // Started keeping the user's own text.
    expect(proposalState({ ...base, cardWrite: { skipped: { uuid: "u1", why: "x" } }, newest: true, status: "review" })).toEqual({ kind: "started", stage: "review" });
    // Still shaping, an older card, or a card the ticket didn't run with (a follow-up proposed after the run) stays as it was.
    expect(proposalState({ ...wrote, status: "planning" })).toEqual({ kind: "written" });
    expect(proposalState({ ...wrote, newest: false, status: "review" })).toEqual({ kind: "written" });
    expect(proposalState({ ...base, newest: true, status: "review" })).toEqual({ kind: "pending", why: null });
  });

  test("the started card's words follow the work", () => {
    expect(proposalNote({ kind: "started", stage: "queued" }, false)).toBe("Your teammate starts when a slot is free.");
    expect(proposalNote({ kind: "started", stage: "working" }, false)).toBe("Your teammate is working on it.");
    expect(proposalNote({ kind: "started", stage: "review" }, false)).toBe("Your teammate finished. Check the result, then mark it done.");
    expect(startedTag("working")).toBe("Moved to In Progress");
    expect(startedTag("review")).toBe("Moved to Need me");
  });
});

describe("Start work and ⌘⇧Enter", () => {
  test("Start work never overwrites a hand edit or an Undo; it writes an unwritten card's text", () => {
    expect(startKeepsText({ kind: "pending", why: "edited" })).toBe(true);
    expect(startKeepsText({ kind: "pending", why: "undone" })).toBe(true);
    expect(startKeepsText({ kind: "written" })).toBe(true);
    expect(startKeepsText({ kind: "pending", why: null })).toBe(false);
    expect(startKeepsText({ kind: "pending", why: "family" })).toBe(false);
  });

  test("the keyboard acts on the newest card only; a written one only when the ticket can start", () => {
    expect(keyActsOnNewest({ kind: "pending", why: null }, false)).toBe(true);
    expect(keyActsOnNewest({ kind: "written" }, true)).toBe(true);
    expect(keyActsOnNewest({ kind: "written" }, false)).toBe(false);
    expect(keyActsOnNewest({ kind: "applied" }, true)).toBe(false);
    expect(keyActsOnNewest(undefined, true)).toBe(false);
  });

  test("the newest card shows its own Start work while the ticket can start, until it started", () => {
    expect(cardOffersStart({ kind: "written" }, true, false)).toBe(true);
    expect(cardOffersStart({ kind: "applied" }, true, false)).toBe(true);
    expect(cardOffersStart({ kind: "pending", why: null }, true, false)).toBe(true);
    expect(cardOffersStart({ kind: "written" }, false, false)).toBe(false);
    expect(cardOffersStart({ kind: "started", stage: "queued" }, true, false)).toBe(false);
    expect(cardOffersStart(undefined, true, false)).toBe(false);
    // A follow-up card offers Start follow-up, not Start work.
    expect(cardOffersStart({ kind: "pending", why: null }, true, true)).toBe(false);
  });
});

test("a legacy star alone never offers Restore original", () => {
  const old = { title: "Mine", body: "Original", important: true };
  expect(offersRestore("u", { undone: "u", original: old }, { title: old.title, body: old.body })).toBe(false);
});
