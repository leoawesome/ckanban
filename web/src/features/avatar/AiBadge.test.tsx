// The AI badge on a teammate's face and the paused face, drawn to markup (AiBadge.tsx, AvatarFace.tsx).
import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FaceWithAi } from "./AiBadge";
import { AvatarFace } from "./AvatarFace";
import { animalMarkup } from "./animals";

const face = (props: Parameters<typeof FaceWithAi>[0]) => renderToStaticMarkup(createElement(FaceWithAi, props));

test("a face with an AI gets that AI's own face as a badge, sized for the face", () => {
  const html = face({ look: { animal: "lion", tile: "navy" }, ai: "codex", size: 44 });
  expect(html).toContain('class="av-ai-wrap"');
  expect(html).toContain('title="Runs on Codex"');
  // The badge is Codex's owl (its default look), 18 px on a 44 px face.
  expect(html).toContain('width="18" height="18"');
  expect(html).toContain(animalMarkup("owl", "idle"));
});

test("no AI, or one the board doesn't know, draws the plain face", () => {
  for (const ai of [undefined, null, "", "llama"]) expect(face({ look: { animal: "lion", tile: "navy" }, ai, size: 22 })).not.toContain("av-ai");
});

test("paused: the idle animal greyed with a clock badge", () => {
  const html = renderToStaticMarkup(createElement(AvatarFace, { look: { animal: "cat", tile: "teal" }, mood: "paused", size: 48 }));
  expect(html).toContain('class="av idle paused"');
  expect(html).toContain("<feColorMatrix");
  expect(html).toContain('class="av-clock"');
  expect(html).toContain(animalMarkup("cat", "idle"));
  // Small faces keep the grey but leave the clock out, like every corner badge.
  expect(renderToStaticMarkup(createElement(AvatarFace, { look: { animal: "cat", tile: "teal" }, mood: "paused", size: 20 }))).not.toContain("av-clock");
});
