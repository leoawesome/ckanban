// The 16 animals as a few rounded 3D shapes each, in head space: the head is about 1 unit across from its middle,
// x to the animal's left as you look at it is negative, y up, z towards you. They follow the flat drawings of mockup g
// (40-unit box, 1 head unit is about 12 of its units). Pure data: avatar3d.ts packs it for the shader.

export const ANIMALS_3D_NAMES = ["fox", "penguin", "lion", "tiger", "panda", "owl", "cat", "bear", "rabbit", "koala", "frog", "dog", "monkey", "cockatoo", "beaver", "elephant"] as const;
export type Animal3DName = (typeof ANIMALS_3D_NAMES)[number];

export type PartKind = "sphere" | "ellipsoid" | "capsule" | "cone" | "ring";
/** Painted patterns the shader knows (part colour w). */
export const PAT = { none: 0, tigerStripes: 1, penguinMask: 2, whiskers: 3, frogMouth: 4 } as const;

export interface PartOpts {
  /** Turn in degrees: the part is turned by rz, then rx, then ry. */
  rx?: number;
  ry?: number;
  rz?: number;
  pat?: number;
}
/**
 * One shape: kind, middle, size, blend, colour (#rrggbb), options.
 * Size: sphere [r]; ellipsoid [rx, ry, rz]; capsule [r, half length along y]; cone [base r, tip r, height along y];
 * ring [radius, thickness, wave] (a wavy torus facing z, for the lion's mane). Blend > 0 melts the part into the
 * ones before it over that distance; 0 keeps a crisp crease.
 */
export type Part = [kind: PartKind, at: [number, number, number], size: number[], blend: number, color: string, opts?: PartOpts];

export interface Animal3D {
  name: string;
  /** The tile colour the animal comes with (mockup g tileOf keys). */
  tile: string;
  /** Eye middle (x for the right eye; the left one is mirrored), y, and dot radius. */
  eye: [number, number, number];
  eyeColor: string;
  /** Soft back light tint at the edges. */
  rim: string;
  parts: Part[];
}

/** The part and its mirror image across x = 0 (give the animal's left one, x < 0). */
function pair(p: Part): Part[] {
  const [k, at, size, blend, color, o = {}] = p;
  const m: PartOpts = { ...o };
  if (o.rz) m.rz = -o.rz;
  if (o.ry) m.ry = -o.ry;
  return [p, [k, [-at[0], at[1], at[2]], size, blend, color, m]];
}

export const ANIMALS_3D: Record<Animal3DName, Animal3D> = {
  fox: { name: "Fox", tile: "navy", eye: [0.36, 0.12, 0.115], eyeColor: "#2b1d14", rim: "#ff9a5a", parts: [
    ["ellipsoid", [0, 0.02, 0], [1.02, 0.86, 0.9], 0, "#e8692a"],
    ...pair(["ellipsoid", [-0.42, -0.3, 0.52], [0.42, 0.32, 0.36], 0.15, "#fff4ea"]),
    ["ellipsoid", [0, -0.32, 0.74], [0.3, 0.22, 0.42], 0.2, "#fff4ea"],
    ["sphere", [0, -0.3, 1.14], [0.095], 0, "#2b1d14"],
    ...pair(["cone", [-0.55, 0.6, -0.05], [0.3, 0.06, 0.7], 0.08, "#e8692a", { rz: 18 }]),
    ...pair(["cone", [-0.55, 0.66, 0.1], [0.17, 0.03, 0.5], 0, "#2b1d14", { rz: 18 }]),
  ] },
  penguin: { name: "Penguin", tile: "sky", eye: [0.26, -0.04, 0.1], eyeColor: "#1d1f24", rim: "#f2f6ff", parts: [
    ["sphere", [0, 0, 0], [1.0], 0, "#283042", { pat: PAT.penguinMask }],
    ["cone", [0, -0.3, 0.88], [0.17, 0.03, 0.34], 0.04, "#ff8a1f", { rx: 125 }],
  ] },
  lion: { name: "Lion", tile: "navy", eye: [0.3, 0.14, 0.1], eyeColor: "#3a2416", rim: "#ffb35a", parts: [
    ["sphere", [0, 0.02, -0.35], [1.02], 0, "#b4572b"],
    ["ring", [0, 0.02, -0.12], [0.98, 0.36, 0.045], 0.1, "#b4572b"],
    ...pair(["sphere", [-0.55, 0.6, 0.08], [0.2], 0.1, "#f2b04c"]),
    ["sphere", [0, 0, 0.1], [0.82], 0.12, "#f2b04c"],
    ["ellipsoid", [0, -0.3, 0.72], [0.42, 0.3, 0.32], 0.12, "#fbe3b0"],
    ["ellipsoid", [0, -0.13, 0.98], [0.13, 0.08, 0.08], 0, "#5a2e1a"],
  ] },
  tiger: { name: "Tiger", tile: "forest", eye: [0.34, 0.14, 0.11], eyeColor: "#2b1d14", rim: "#ffb066", parts: [
    ["ellipsoid", [0, 0, 0], [1.02, 0.9, 0.9], 0, "#f08a24", { pat: PAT.tigerStripes }],
    ...pair(["sphere", [-0.62, 0.62, 0], [0.28], 0.08, "#f08a24"]),
    ...pair(["sphere", [-0.62, 0.64, 0.14], [0.15], 0, "#fbe3c4"]),
    ...pair(["ellipsoid", [-0.32, -0.36, 0.58], [0.4, 0.3, 0.32], 0.15, "#fff4e6"]),
    ["ellipsoid", [0, -0.2, 0.92], [0.13, 0.08, 0.08], 0, "#2b1d14"],
  ] },
  panda: { name: "Panda", tile: "forest", eye: [0.35, 0.02, 0.105], eyeColor: "#ffffff", rim: "#d8e4ff", parts: [
    ["sphere", [0, -0.05, 0], [0.97], 0, "#f6f4ef"],
    ...pair(["sphere", [-0.7, 0.7, -0.1], [0.36], 0.08, "#1d1f24"]),
    ...pair(["ellipsoid", [-0.36, -0.02, 0.76], [0.27, 0.36, 0.2], 0.03, "#1d1f24", { rz: -32 }]),
    ["ellipsoid", [0, -0.4, 0.62], [0.36, 0.26, 0.32], 0.15, "#f6f4ef"],
    ["ellipsoid", [0, -0.3, 0.9], [0.15, 0.1, 0.09], 0, "#1d1f24"],
  ] },
  owl: { name: "Owl", tile: "violet", eye: [0.38, 0.0, 0.13], eyeColor: "#2b1d14", rim: "#ffd9a8", parts: [
    ["sphere", [0, -0.08, 0], [0.97], 0, "#a8743f"],
    ...pair(["cone", [-0.48, 0.58, 0], [0.27, 0.02, 0.62], 0.08, "#a8743f", { rz: 30 }]),
    ...pair(["ellipsoid", [-0.38, 0.0, 0.66], [0.43, 0.43, 0.24], 0.06, "#fff8ea"]),
    ["cone", [0, -0.14, 0.92], [0.14, 0.02, 0.32], 0.03, "#ff8a1f", { rx: 140 }],
  ] },
  cat: { name: "Cat", tile: "teal", eye: [0.35, 0.02, 0.135], eyeColor: "#e4ff52", rim: "#eef4ff", parts: [
    ["ellipsoid", [0, -0.08, 0], [0.97, 0.85, 0.85], 0, "#4a4f5c", { pat: PAT.whiskers }],
    ...pair(["cone", [-0.56, 0.46, 0], [0.32, 0.03, 0.74], 0.08, "#4a4f5c", { rz: 24 }]),
    ...pair(["cone", [-0.56, 0.52, 0.15], [0.17, 0.02, 0.52], 0, "#f2a0b0", { rz: 24 }]),
    ["ellipsoid", [0, -0.3, 0.83], [0.1, 0.065, 0.06], 0, "#f28fa0"],
  ] },
  bear: { name: "Bear", tile: "sky", eye: [0.35, 0.1, 0.11], eyeColor: "#2b1d14", rim: "#ffc48a", parts: [
    ["sphere", [0, -0.07, 0], [0.95], 0, "#8a5a36"],
    ...pair(["sphere", [-0.68, 0.7, -0.05], [0.35], 0.08, "#8a5a36"]),
    ...pair(["sphere", [-0.66, 0.7, 0.18], [0.18], 0, "#c48a5a"]),
    ["ellipsoid", [0, -0.4, 0.62], [0.44, 0.34, 0.36], 0.12, "#d9b08a"],
    ["ellipsoid", [0, -0.27, 0.97], [0.18, 0.12, 0.1], 0, "#2b1d14"],
  ] },
  rabbit: { name: "Rabbit", tile: "coral", eye: [0.31, -0.12, 0.105], eyeColor: "#2b1d14", rim: "#ffb3a8", parts: [
    ["sphere", [0, -0.24, 0], [0.86], 0, "#f4f1ea"],
    ...pair(["ellipsoid", [-0.36, 0.8, -0.05], [0.21, 0.56, 0.13], 0.1, "#f4f1ea", { rz: 12 }]),
    ...pair(["ellipsoid", [-0.36, 0.8, 0.05], [0.1, 0.4, 0.06], 0, "#f6b3c0", { rz: 12 }]),
    ["ellipsoid", [0, -0.42, 0.82], [0.1, 0.065, 0.06], 0, "#f28fa0"],
  ] },
  koala: { name: "Koala", tile: "forest", eye: [0.38, 0.06, 0.1], eyeColor: "#2b2f36", rim: "#cfe6ff", parts: [
    ["sphere", [0, -0.1, 0], [0.9], 0, "#8e9aa6"],
    ...pair(["sphere", [-0.8, 0.48, -0.1], [0.46], 0.1, "#8e9aa6"]),
    ...pair(["ellipsoid", [-0.8, 0.48, 0.22], [0.26, 0.26, 0.14], 0, "#d6dde4"]),
    ["ellipsoid", [0, -0.24, 0.84], [0.22, 0.3, 0.16], 0.02, "#2b2f36"],
  ] },
  frog: { name: "Frog", tile: "navy", eye: [0.52, 0.6, 0.105], eyeColor: "#1d1f24", rim: "#b8ff9a", parts: [
    ["ellipsoid", [0, -0.2, 0], [1.02, 0.78, 0.8], 0, "#5bbf5a", { pat: PAT.frogMouth }],
    ...pair(["sphere", [-0.52, 0.56, 0.02], [0.42], 0.12, "#5bbf5a"]),
    ...pair(["sphere", [-0.52, 0.6, 0.16], [0.3], 0, "#ffffff"]),
  ] },
  dog: { name: "Dog", tile: "sand", eye: [0.32, 0.12, 0.11], eyeColor: "#2b1d14", rim: "#ffd9a0", parts: [
    ["ellipsoid", [0, -0.03, 0], [0.87, 0.9, 0.85], 0, "#d9a066"],
    ...pair(["ellipsoid", [-0.86, 0.08, -0.02], [0.22, 0.55, 0.3], 0.05, "#5a3b26", { rz: -14 }]),
    ["ellipsoid", [0, -0.42, 0.6], [0.42, 0.32, 0.36], 0.12, "#f4e2c8"],
    ["ellipsoid", [0, -0.26, 0.95], [0.19, 0.13, 0.11], 0, "#2b1d14"],
  ] },
  monkey: { name: "Monkey", tile: "mint", eye: [0.27, 0.12, 0.105], eyeColor: "#2b1a12", rim: "#ffc79a", parts: [
    ["sphere", [0, 0.02, 0], [0.9], 0, "#6f4128"],
    ...pair(["sphere", [-0.92, 0.04, -0.05], [0.34], 0.06, "#6f4128"]),
    ...pair(["ellipsoid", [-0.95, 0.04, 0.2], [0.21, 0.21, 0.13], 0, "#f3c79c"]),
    ...pair(["ellipsoid", [-0.27, 0.12, 0.62], [0.35, 0.38, 0.32], 0.08, "#f3c79c"]),
    ["ellipsoid", [0, -0.38, 0.62], [0.56, 0.36, 0.4], 0.1, "#f3c79c"],
    ["ellipsoid", [0, -0.2, 1.0], [0.11, 0.06, 0.05], 0, "#4a2a1a"],
    ["cone", [0, 0.98, 0.05], [0.2, 0.04, 0.32], 0.1, "#6f4128", { rz: -14 }],
  ] },
  cockatoo: { name: "Cockatoo", tile: "violet", eye: [0.38, 0.1, 0.11], eyeColor: "#1d1f24", rim: "#fff3c0", parts: [
    ["ellipsoid", [0, -0.1, 0], [0.9, 0.88, 0.86], 0, "#f8f5ee"],
    ["ellipsoid", [0, 0.86, -0.02], [0.14, 0.44, 0.13], 0.05, "#ffc928"],
    ...pair(["ellipsoid", [-0.27, 0.78, -0.02], [0.13, 0.38, 0.12], 0.05, "#ffc928", { rz: 26 }]),
    ...pair(["ellipsoid", [-0.5, -0.24, 0.6], [0.19, 0.14, 0.14], 0.03, "#ffb9a0"]),
    ["ellipsoid", [0, -0.14, 0.86], [0.23, 0.22, 0.27], 0, "#454b59"],
    ["ellipsoid", [0, -0.34, 0.94], [0.13, 0.19, 0.16], 0.1, "#454b59"],
  ] },
  beaver: { name: "Beaver", tile: "teal", eye: [0.36, 0.2, 0.105], eyeColor: "#2b1d14", rim: "#ffcf9e", parts: [
    ["ellipsoid", [0, -0.02, 0], [0.98, 0.9, 0.88], 0, "#a35a2c"],
    ...pair(["sphere", [-0.72, 0.68, -0.08], [0.22], 0.06, "#7c3f1d"]),
    ...pair(["ellipsoid", [-0.3, -0.24, 0.68], [0.38, 0.29, 0.34], 0.08, "#eac196"]),
    ["ellipsoid", [0, 0.0, 0.94], [0.22, 0.15, 0.12], 0, "#2b1d14"],
    ...pair(["ellipsoid", [-0.12, -0.6, 0.86], [0.125, 0.25, 0.08], 0, "#ffffff"]),
  ] },
  elephant: { name: "Elephant", tile: "coral", eye: [0.38, 0.22, 0.1], eyeColor: "#20283a", rim: "#e0ecff", parts: [
    ["sphere", [0, 0.12, 0], [0.8], 0, "#86a3cf"],
    ...pair(["ellipsoid", [-0.92, 0.16, -0.16], [0.48, 0.66, 0.15], 0.05, "#86a3cf", { ry: -12 }]),
    ...pair(["ellipsoid", [-0.94, 0.14, 0.0], [0.31, 0.46, 0.09], 0, "#f4b6c2", { ry: -12 }]),
    ["capsule", [0, -0.3, 0.84], [0.24, 0.2], 0.12, "#86a3cf", { rx: -18 }],
    ["capsule", [0, -0.61, 0.96], [0.19, 0.17], 0.12, "#86a3cf", { rx: -8 }],
    ...pair(["cone", [-0.36, -0.52, 0.72], [0.1, 0.03, 0.34], 0, "#fffaf0", { rx: 165 }]),
  ] },
};

export const isAnimal3D = (v: unknown): v is Animal3DName => typeof v === "string" && (ANIMALS_3D_NAMES as readonly string[]).includes(v);
