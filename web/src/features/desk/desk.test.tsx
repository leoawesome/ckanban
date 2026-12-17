// The desk parts drawn to markup, and their pure rules (desk.ts, poses.ts).
import { describe, expect, test } from "bun:test";
import { createElement, type ComponentProps, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { animalMarkup } from "../avatar/animals";
import { AVATAR_ANIMALS } from "../avatar/avatarLook";
import { CloseUpDesk } from "./CloseUpDesk";
import { badgeLook, DESK_STATES, deskMate, edgePieces, handleList, mateWords } from "./desk";
import { DeskEdge } from "./DeskEdge";
import { DeskFace, FaceStack } from "./DeskFace";
import { DeskStrip } from "./DeskStrip";
import { poseMarkup } from "./poses";
import { BenchSeat, OptionRow, radioStep, TeammateRow } from "./rows";

const draw = <C extends FunctionComponent<any>>(c: C, props: ComponentProps<C>) => renderToStaticMarkup(createElement(c, props));
const claude = deskMate("claude", { ai: "claude", name: "Claude" });
const reviewer = deskMate("@reviewer", { ai: "codex" });

describe("deskMate", () => {
  test("the saved face wins, and the badge is the AI's face as it is now", () => {
    expect(reviewer.handle).toBe("reviewer");
    expect(reviewer.look).toEqual({ animal: "panda", tile: "violet" });
    expect(reviewer.aiLook).toEqual({ animal: "owl", tile: "mint" });
    const m = deskMate("reviewer", { ai: "codex", saved: { reviewer: { animal: "dog" }, codex: { animal: "frog", tile: "navy" } } });
    expect([m.look.animal, m.aiLook?.animal]).toEqual(["dog", "frog"]);
  });
  test("no badge when both animals are the same, or the AI isn't known", () => {
    expect(badgeLook(claude)).toBeNull();
    expect(badgeLook(deskMate("qa", { ai: "llama" }))).toBeNull();
    expect(badgeLook(reviewer)?.animal).toBe("owl");
  });
});

test("words: handles with their state, and lists", () => {
  expect(mateWords(reviewer, "resting")).toBe("@reviewer, resting");
  expect(mateWords(reviewer)).toBe("@reviewer");
  expect(handleList([claude])).toBe("@claude");
  expect(handleList([claude, reviewer, { handle: "qa" }])).toBe("@claude, @reviewer and @qa");
});

describe("the edge", () => {
  const kinds = (s: number, d: number, mini = false) => edgePieces(s, d, mini).map((p) => p.kind[0]).join("");
  test("done steps, the one on now, then wood; all done has no step on now", () => {
    expect(kinds(5, 2)).toBe("ddnww");
    expect(kinds(3, 3)).toBe("ddd");
    expect(kinds(3, 0)).toBe("nww");
  });
  test("no steps or odd numbers stay a sane line", () => {
    for (const [s, d] of [[0, 0], [-1, 3], [NaN, NaN]]) expect(edgePieces(s, d)).toEqual([{ kind: "wood", n: 1 }]);
    expect(kinds(3, 9)).toBe("ddd");
    expect(kinds(3, -2)).toBe("nww");
  });
  test("many steps become one stretch per kind, weighted", () => {
    expect(edgePieces(40, 12)).toEqual([{ kind: "done", n: 12 }, { kind: "now", n: 1 }, { kind: "wood", n: 27 }]);
    expect(edgePieces(12, 0, true)).toEqual([{ kind: "now", n: 1 }, { kind: "wood", n: 11 }]);
    expect(edgePieces(40, 40)).toEqual([{ kind: "done", n: 40 }]);
  });
  test("it says how far it is; a plain edge says nothing", () => {
    expect(draw(DeskEdge, { steps: 7, done: 3 })).toContain('role="img" aria-label="3 of 7 steps done"');
    expect(draw(DeskEdge, {})).toBe('<div class="dk-edge working full" aria-hidden="true"><i class="wood"></i></div>');
  });
});

describe("faces", () => {
  test("poses from 48px up; below that the plain head, eyes closed while resting", () => {
    for (const a of AVATAR_ANIMALS) {
      expect(poseMarkup(a, "working", 48)).toContain("dk-laptop");
      expect(poseMarkup(a, "needs", 48)).toContain("dk-hand");
      expect(poseMarkup(a, "meeting", 48)).toContain("dk-phones");
      for (const s of DESK_STATES) expect(poseMarkup(a, s, 47)).not.toMatch(/dk-(laptop|hand|phones)/);
      expect(poseMarkup(a, "working", 44)).toContain(animalMarkup(a, "idle"));
      for (const size of [20, 44, 96]) expect(poseMarkup(a, "resting", size)).toContain("dk-shut");
      expect(poseMarkup(a, "choose", 44)).toContain("dk-shut");
    }
  });
  test("one corner mark; the raised hand replaces it from 48px", () => {
    const mark = (state: (typeof DESK_STATES)[number], size: number) => (draw(DeskFace, { mate: claude, state, size }).match(/dk-mark/g) ?? []).length;
    expect(DESK_STATES.map((s) => mark(s, 44))).toEqual([0, 1, 1, 1, 1, 0, 1]);
    expect(DESK_STATES.map((s) => mark(s, 48))).toEqual([0, 1, 1, 0, 0, 0, 1]);
    expect(mark("working", 16)).toBe(0);
  });
  test("the AI badge: from 36px, only when its animal differs, and it can be left out", () => {
    const has = (p: ComponentProps<typeof DeskFace>) => draw(DeskFace, p).includes('class="av-ai"');
    expect(has({ mate: reviewer, size: 44 })).toBe(true);
    expect(has({ mate: reviewer, size: 24 })).toBe(false);
    expect(has({ mate: reviewer, size: 44, ai: false })).toBe(false);
    expect(has({ mate: claude, size: 44 })).toBe(false);
  });
  test("a stack stops at max and says the rest; with a label it is read out", () => {
    const html = draw(FaceStack, { mates: [claude, reviewer, deskMate("qa")], max: 2, label: "In the meeting" });
    expect(html.match(/dk-face/g)).toHaveLength(2);
    expect(html).toContain("+1");
    expect(html).toContain('role="img" aria-label="In the meeting"');
  });
});

describe("the strip", () => {
  const base = { ticketId: "one", mate: claude, state: "working" as const, title: "@claude is working", sub: "Step 3 of 7" };
  test("plain text without onOpen, a button with it, an empty seat without a teammate", () => {
    expect(draw(DeskStrip, base)).not.toContain("<button");
    expect(draw(DeskStrip, { ...base, onOpen: () => {} })).toContain('aria-haspopup="dialog"');
    expect(draw(DeskStrip, { ...base, mate: null, title: "Nobody sits here yet" })).toContain("dk-seat");
  });
  test("visitors: at most three faces, every name for a screen reader; a meeting replaces the stack but keeps visitor names", () => {
    const five = ["codex", "reviewer", "qa", "breaker", "security"].map((h) => deskMate(h));
    const html = draw(DeskStrip, { ...base, visitors: five });
    expect(html).toContain('aria-label="@codex, @reviewer, @qa, @breaker and @security visiting"');
    expect(html).toContain("@codex, @reviewer +3 visiting");
    expect(html).toContain('class="sr-only"> including @qa, @breaker and @security');
    const pair = five.slice(1, 3);
    expect(draw(DeskStrip, { ...base, meeting: pair, reviewing: pair })).toContain("@reviewer, @qa are reviewing");
    expect(draw(DeskStrip, { ...base, meeting: pair })).toContain("@reviewer, @qa are in the meeting");
    expect(html).toContain("dk-m-work");
    expect(html).toContain('class="dk-more">+2');
    expect(html.match(/dk-face/g)).toHaveLength(4); // seated teammate and three visitors
    const met = draw(DeskStrip, { ...base, visitors: five, meeting: five.slice(0, 2) });
    expect(met).toContain("In the meeting: @codex and @reviewer");
    expect(met).toContain("+3 visiting");
    expect(met.match(/dk-face/g)).toHaveLength(3);
  });
  test("the part under the edge only shows when there is something in it", () => {
    expect(draw(DeskStrip, base)).not.toContain("dk-strip-more");
    expect(draw(DeskStrip, { ...base, warn: "This ticket used your Chrome." })).toContain("This ticket used your Chrome.");
  });
});

test("rows: the default tag, what needs you, an off row with its reason", () => {
  const row = draw(TeammateRow, { mate: claude, does: "Plans and builds", where: "2 desks", needs: "1 needs you", isDefault: true, selected: true });
  for (const s of ["@claude", "Default", "2 desks", "1 needs you", 'aria-current="true"']) expect(row).toContain(s);
  const off = draw(OptionRow, { mate: reviewer, sub: "Free now", off: "Resting till 16:00" });
  expect(off).toContain('aria-disabled="true"');
  expect(off).toContain("Resting till 16:00");
  expect(off).not.toContain("Free now");
  expect(off).not.toContain("disabled=\"\"");
  expect(draw(OptionRow, { mate: claude, picked: true })).toContain('role="radio" aria-checked="true"');
  expect(draw(BenchSeat, { mate: reviewer, note: "just visited" })).not.toContain("<button");
});

test("arrow keys wrap round a set of radios", () => {
  expect(radioStep("ArrowRight", 2, 3)).toBe(0);
  expect(radioStep("ArrowUp", 0, 3)).toBe(2);
  expect(radioStep("End", 0, 3)).toBe(2);
  expect(radioStep("Home", 2, 3)).toBe(0);
  expect(radioStep("Enter", 0, 3)).toBeNull();
  expect(radioStep("ArrowDown", 0, 0)).toBeNull();
});

describe("close up", () => {
  test("the plain name on the plate, smaller letters when it is long, none for null", () => {
    expect(draw(CloseUpDesk, { mate: claude })).toContain('<div class="dk-plate">Claude</div>');
    expect(draw(CloseUpDesk, { mate: deskMate("accessibility-and-translations") })).toContain("dk-plate long");
    expect(draw(CloseUpDesk, { mate: claude, plate: null })).not.toContain("dk-plate");
  });
  test("an empty desk has no head and no paws; a resting one sleeps", () => {
    expect(draw(CloseUpDesk, { mate: null, plate: "Nobody here yet" })).not.toMatch(/dk-head|dk-paw/);
    const html = draw(CloseUpDesk, { mate: claude, state: "resting" });
    expect(html).toContain("dk-shut");
    expect(html).toContain("dk-close resting");
  });
});
