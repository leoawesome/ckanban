import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ART_FILES, ART_VERSION } from "./version";

/** FNV-1a (32 bit) of the artwork files' text, as 8 hex digits. */
function fingerprint(): string {
  let h = 0x811c9dc5;
  for (const f of ART_FILES) {
    const text = readFileSync(join(import.meta.dir, f), "utf8").replace(/\r\n/g, "\n");
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16).padStart(8, "0");
}

test("ART_VERSION matches the artwork: a changed animal, shader, motion or bake step needs a new version", () => {
  // Pictures kept across reloads are stored under ART_VERSION (../face3d.ts). If this fails, you changed how the
  // animals look or move: set ART_VERSION in version.ts to the value below, so every browser bakes them again.
  expect(ART_VERSION).toBe(fingerprint());
});
