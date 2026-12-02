// Turns an animal's parts into the four uniform arrays the shader reads (pure, no WebGL here).
import type { Animal3D, PartKind } from "./animals3d";

/** Most parts one animal may have; the shader has the same number (MAXP in shader.ts). */
export const MAXP = 12;
const KIND: Record<PartKind, number> = { sphere: 0, ellipsoid: 1, capsule: 2, cone: 3, ring: 4 };

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];

/** #rrggbb as 0..1 sRGB. */
export const srgb = (hex: string): Vec3 => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255) as Vec3;
};
/** #rrggbb as linear light (gamma 2.2), what the shader lights. */
export const lin = (hex: string): Vec3 => srgb(hex).map((v) => Math.pow(v, 2.2)) as Vec3;

const mul = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

/** World-to-part turn as a quaternion (x, y, z, w): the part is turned by Rz*Rx*Ry (degrees), so points are turned
 *  back by its inverse. */
export function quatOf(rx: number, ry: number, rz: number): Quat {
  const h = (a: number) => (a * Math.PI) / 360;
  const qx: Quat = [Math.sin(h(rx)), 0, 0, Math.cos(h(rx))];
  const qy: Quat = [0, Math.sin(h(ry)), 0, Math.cos(h(ry))];
  const qz: Quat = [0, 0, Math.sin(h(rz)), Math.cos(h(rz))];
  const q = mul(mul(qz, qx), qy);
  return [-q[0], -q[1], -q[2], q[3]];
}

/** Turns v by q, as qrot in the shader. */
export function qrot(q: Quat, v: Vec3): Vec3 {
  const c = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const u: Vec3 = [q[0], q[1], q[2]];
  const t = c(u, v);
  const inner = c(u, [t[0] + q[3] * v[0], t[1] + q[3] * v[1], t[2] + q[3] * v[2]]);
  return [v[0] + 2 * inner[0], v[1] + 2 * inner[1], v[2] + 2 * inner[2]];
}

export interface Packed {
  n: number;
  /** Middle xyz, kind. */
  P: Float32Array;
  /** Size xyz, blend. */
  S: Float32Array;
  /** Linear colour rgb, pattern. */
  C: Float32Array;
  /** Turn quaternion. */
  Q: Float32Array;
}

export function packAnimal(an: Animal3D): Packed {
  if (an.parts.length > MAXP) throw new Error(`${an.name} has ${an.parts.length} parts; the shader takes ${MAXP}`);
  const P = new Float32Array(MAXP * 4), S = new Float32Array(MAXP * 4), C = new Float32Array(MAXP * 4), Q = new Float32Array(MAXP * 4);
  an.parts.forEach(([kind, at, size, blend, color, o = {}], i) => {
    P.set([at[0], at[1], at[2], KIND[kind]], i * 4);
    S.set([size[0], size[1] ?? 0, size[2] ?? 0, blend], i * 4);
    const L = lin(color);
    C.set([L[0], L[1], L[2], o.pat ?? 0], i * 4);
    Q.set(quatOf(o.rx ?? 0, o.ry ?? 0, o.rz ?? 0), i * 4);
  });
  return { n: an.parts.length, P, S, C, Q };
}
