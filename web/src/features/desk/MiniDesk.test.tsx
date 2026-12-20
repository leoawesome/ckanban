import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AVATAR_ANIMALS } from "../avatar/avatarLook";
import { animalMarkup } from "../avatar/animals";
import { poseAt } from "../avatar/three/motion";
import { deskMate } from "./desk";
import { MiniDesk, type MiniDeskProps } from "./MiniDesk";

const mate = deskMate("reviewer", { ai: "codex" });
const visitor = deskMate("claude");
const draw = (props: Partial<MiniDeskProps>) => renderToStaticMarkup(createElement(MiniDesk, {
  mate, state: "working", ticketId: "one", ...props,
}));

test("the card uses the saved animal, no guests or live renderer, and a stable phase per ticket", () => {
  for (const animal of AVATAR_ANIMALS) {
    const card = draw({ small: true, mate: deskMate("reviewer", { saved: { reviewer: { animal } } }),
      scene: { kind: "visit", visitor }, eventId: 1 });
    expect(card).toContain(animalMarkup(animal, "idle"));
    expect(card).not.toMatch(/md-guest|md-live|<canvas|md-steam|av-ai/);
    expect(card.includes("md-tail")).toBe(animal === "fox");
  }
  const phase = (ticketId: string) => draw({ small: true, ticketId }).match(/--md-phase:[^"]+/)?.[0];
  expect(phase("one")).toBeTruthy();
  expect(phase("one")).toBe(phase("one"));
  expect(phase("one")).not.toBe(phase("two"));
});

test("open scenes retain the lead, separate review from visiting and animate only live arrivals", () => {
  const scene = { kind: "visit" as const, visitor };
  const visit = draw({ scene });
  expect(visit).toContain("md-guest");
  expect(visit).toContain("md-lead");
  expect(visit).not.toContain("av-ai");
  expect(visit).not.toContain("md-live");
  expect(draw({ scene, eventId: 0 })).toContain("md-live");
  const review = draw({ scene: { kind: "review", specialists: [visitor, deskMate("codex")] } });
  expect(review).toContain("md-group");
  expect(review).not.toContain("md-guest");
  expect(draw({ scene: { kind: "note" } })).toContain("md-letter");
  expect(draw({ state: "choose", scene })).toContain("md-nap");
  expect(draw({ state: "resting", scene })).not.toContain("md-guest");
  expect(poseAt("idle", 27 / 8).blink).toBeGreaterThan(.85);
});

test("waiting never types, and sleep has separate breathing and drift layers at both sizes", () => {
  for (const small of [true, false]) {
    expect(draw({ small, state: "meeting" })).not.toMatch(/md-work|md-typing/);
    expect(draw({ small, state: "working" })).toContain("md-typing");
    for (const state of ["resting", "choose"] as const) {
      expect(draw({ small, state, still: true })).toMatch(/md-nap.*md-still.*md-breath.*md-drift/);
    }
  }
});
