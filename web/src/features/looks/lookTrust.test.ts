// The allowed list (lookTrust.ts) and the built-in SHA-256 it falls back to on plain http (sha256.ts).
import { beforeEach, expect, test } from "bun:test";

// A plain localStorage for Bun (the list lives there in the browser).
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
};
const { allowedState, allowLook, disallowLook, hashKind, hashPage, MAX_ALLOWED } = await import("./lookTrust");
const { sha256Hex } = await import("./sha256");
const { switchOffLook } = await import("./lookChoice");

beforeEach(() => store.clear());
const enc = (s: string) => new TextEncoder().encode(s);
const subtleHex = async (b: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b)), (x) => x.toString(16).padStart(2, "0")).join("");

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

test("hashPage gives sha256:<hex>, the same with crypto.subtle and without it", async () => {
  expect(hashKind()).toBe("subtle");
  const withSubtle = await hashPage("<p>look</p>");
  expect(withSubtle).toMatch(/^sha256:[0-9a-f]{64}$/);
  const real = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
  Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
  try {
    expect(hashKind()).toBe("builtin");
    expect(await hashPage("<p>look</p>")).toBe(withSubtle);
  } finally {
    Object.defineProperty(globalThis, "crypto", real);
  }
});

test("a look is allowed by its key and page hash; a changed page asks again with 'changed'", async () => {
  const a = await hashPage("<p>v1</p>");
  const b = await hashPage("<p>v2</p>");
  expect(allowedState("user:night", a)).toBe("new");
  allowLook("user:night", a);
  expect(allowedState("user:night", a)).toBe("yes");
  expect(allowedState("user:night", b)).toBe("changed");
  // Another id with the same page is a different look: it asks (renaming the folder can't skip the note).
  expect(allowedState("user:night2", a)).toBe("new");
  // Allowing the new page replaces the old answer.
  allowLook("user:night", b);
  expect(allowedState("user:night", b)).toBe("yes");
  expect(allowedState("user:night", a)).toBe("changed");
});

test("only user looks with a real hash are stored, and junk in the store is ignored", async () => {
  const h = await hashPage("x");
  allowLook("builtin:office", h);
  allowLook("user:../x", h);
  allowLook("user:ok", "sha256:short");
  expect(store.get("ckanban.lookAllowed") ?? "[]").toBe("[]");
  expect(allowedState("builtin:office", h)).toBe("new");
  store.set("ckanban.lookAllowed", "{not json");
  expect(allowedState("user:ok", h)).toBe("new");
  store.set("ckanban.lookAllowed", JSON.stringify([{ key: "user:ok", hash: "sha256:nope" }, { key: "user:ok", hash: h }]));
  expect(allowedState("user:ok", h)).toBe("yes");
});

test("the list keeps at most MAX_ALLOWED looks, dropping the oldest", async () => {
  const h = await hashPage("x");
  for (let i = 0; i < MAX_ALLOWED + 5; i++) allowLook(`user:l${i}`, h);
  expect(JSON.parse(store.get("ckanban.lookAllowed")!).length).toBe(MAX_ALLOWED);
  expect(allowedState("user:l0", h)).toBe("new");
  expect(allowedState(`user:l${MAX_ALLOWED + 4}`, h)).toBe("yes");
  // Allowing an old one again moves it to the newest end.
  allowLook("user:l5", h);
  allowLook("user:new", h);
  expect(allowedState("user:l5", h)).toBe("yes");
});

test("disallowLook, and switching a look off for trying to leave, take its allowed mark away", async () => {
  const h = await hashPage("x");
  allowLook("user:a", h);
  allowLook("user:b", h);
  disallowLook("user:a");
  expect(allowedState("user:a", h)).toBe("new");
  expect(allowedState("user:b", h)).toBe("yes");
  switchOffLook("user:b", "B");
  expect(allowedState("user:b", h)).toBe("new");
});
