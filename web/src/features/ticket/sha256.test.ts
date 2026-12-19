import { expect, test } from "bun:test";
import { sha256Hex } from "./sha256";

const enc = (s: string) => new TextEncoder().encode(s);
const subtleHex = async (b: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)), (x) => x.toString(16).padStart(2, "0")).join("");

test("the built-in SHA-256 matches the standard vectors and the browser's own for many lengths", async () => {
  expect(sha256Hex(enc(""))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  expect(sha256Hex(enc("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(sha256Hex(enc("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  for (const n of [1, 55, 56, 63, 64, 65, 119, 120, 1000, 70_000]) {
    const b = new Uint8Array(n).map((_, i) => (i * 31 + n) & 0xff);
    expect(sha256Hex(b)).toBe(await subtleHex(b));
  }
  // Text outside ASCII is hashed as UTF-8, the same both ways.
  const html = "<p>Ünïcødé 🦊</p>";
  expect(sha256Hex(enc(html))).toBe(await subtleHex(enc(html)));
});
