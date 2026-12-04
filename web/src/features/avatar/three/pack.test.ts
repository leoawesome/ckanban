import { describe, expect, test } from "bun:test";
import { ANIMALS_3D, ANIMALS_3D_NAMES, isAnimal3D } from "./animals3d";
import { MAXP, lin, packAnimal, qrot, quatOf, srgb } from "./pack";

const near = (a: number[], b: number[]) => a.forEach((v, i) => expect(Math.abs(v - b[i])).toBeLessThan(1e-6));

describe("animals", () => {
  test("all 12, each fits the shader, with valid colours and eyes on the face", () => {
    expect(ANIMALS_3D_NAMES.length).toBe(12);
    for (const k of ANIMALS_3D_NAMES) {
      const a = ANIMALS_3D[k];
      expect(a.parts.length).toBeGreaterThan(0);
      expect(a.parts.length).toBeLessThanOrEqual(MAXP);
      for (const c of [a.eyeColor, a.rim, ...a.parts.map((p) => p[4])]) expect(c).toMatch(/^#[0-9a-f]{6}$/);
      expect(a.eye[0]).toBeGreaterThan(0);
      expect(a.eye[2]).toBeGreaterThan(0.08);
      expect(["black", "white", "cream", "sky", "navy", "teal", "forest", "mint", "sand", "coral", "violet"]).toContain(a.tile);
    }
  });
  test("parts stay inside the picture (the frame shows about ±1.55 head units)", () => {
    for (const k of ANIMALS_3D_NAMES) for (const [, at, size] of ANIMALS_3D[k].parts) expect(Math.abs(at[1]) + Math.max(...size.slice(0, 2))).toBeLessThan(1.5);
  });
  test("animal names check", () => {
    expect(isAnimal3D("koala")).toBe(true);
    expect(isAnimal3D("unicorn")).toBe(false);
  });
});

describe("packing", () => {
  test("puts each part's middle, kind, size, blend, colour and pattern in place", () => {
    const pk = packAnimal(ANIMALS_3D.penguin);
    expect(pk.n).toBe(2);
    for (const a of [pk.P, pk.S, pk.C, pk.Q]) expect(a.length).toBe(MAXP * 4);
    near([...pk.P.slice(0, 4)], [0, 0, 0, 0]); // sphere
    near([...pk.P.slice(4, 8)], [0, -0.3, 0.88, 3]); // cone
    near([...pk.S.slice(4, 8)], [0.17, 0.03, 0.34, 0.04]);
    near([...pk.C.slice(0, 3)], lin("#283042"));
    expect(pk.C[3]).toBe(2); // penguin mask pattern
  });
  test("mirrored pairs turn the other way", () => {
    const fox = ANIMALS_3D.fox.parts.filter((p) => p[0] === "cone");
    expect(fox[0][1][0]).toBe(-fox[1][1][0]);
    expect(fox[0][5]?.rz).toBe(-(fox[1][5]?.rz ?? 0));
  });
  test("too many parts is an error", () => {
    const big = { ...ANIMALS_3D.fox, parts: Array.from({ length: MAXP + 1 }, () => ANIMALS_3D.fox.parts[0]) };
    expect(() => packAnimal(big)).toThrow();
  });
  test("colours: sRGB and linear", () => {
    near(srgb("#ff8000"), [1, 128 / 255, 0]);
    near(lin("#ffffff"), [1, 1, 1]);
    expect(lin("#808080")[0]).toBeLessThan(0.25);
  });
  test("a part turned +90° about z (left ear tilting out) has its up along world -x", () => {
    near(qrot(quatOf(0, 0, 90), [-1, 0, 0]), [0, 1, 0]);
    near(qrot(quatOf(0, 0, 0), [0.3, 0.2, 0.1]), [0.3, 0.2, 0.1]);
    // the penguin's beak (rx 90) points at the viewer
    near(qrot(quatOf(90, 0, 0), [0, 0, 1]), [0, 1, 0]);
  });
});
