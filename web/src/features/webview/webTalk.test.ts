import { expect, test } from "bun:test";
import { cleanUrl, keyFor, MAX_TEXT, readBoard, shortUrl, textPieces } from "./webTalk";

const read = (m: unknown) => readBoard(JSON.stringify(m));
const key = (k: string, more: object = {}) => keyFor({ key: k, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...more });

test("only the messages of the contract count, and what is missing gets a safe value", () => {
  expect(readBoard("not json")).toBeNull();
  for (const m of [null, 5, [], {}, { t: "evil" }, { t: "started" }, { t: "picture", n: 1, w: 0, h: 9 }, { t: "question", id: "q", kind: "run" }, { t: "note", text: "" }]) expect(read(m)).toBeNull();
  expect(read({ t: "page", url: "http://localhost:1/", signedIn: "yes" })).toEqual({ t: "page", page: { url: "http://localhost:1/", share: "", title: "", loading: false, back: false, local: false, signedIn: false } });
  expect(read({ t: "wait", by: null, place: 2 })).toEqual({ t: "wait", by: null, place: 2 });
  expect(read({ t: "error", code: "new-one", text: "x" })).toMatchObject({ code: "failed" });
  expect(read({ t: "closed", why: "?" })).toMatchObject({ why: "ended" });
});

test("the page's own words come as short plain text", () => {
  const p = read({ t: "page", url: "javascript:alert(1)", title: `a\u202e\u0000b\n${"x".repeat(9999)}` });
  if (p?.t !== "page") throw new Error("no page");
  expect(p.page.url).toBe("");
  expect(p.page.title).not.toMatch(/[\u202e\u0000\n]/);
  expect(p.page.title.length).toBeLessThanOrEqual(300);
  const q = read({ t: "question", id: "1", kind: "confirm", text: `One\nTwo\n\n\n\n\n\nThree${"y".repeat(9999)}` });
  if (q?.t !== "question") throw new Error("no question");
  expect(q.question.text).toStartWith("One\nTwo\n\nThree");
  expect(q.question.text.length).toBeLessThanOrEqual(2000);
});

test("a password's value never gets in, however the board marks it", () => {
  for (const f of [{ kind: "password", value: "s3cret" }, { kind: "text", password: true, value: "s3cret" }]) {
    expect(read({ t: "field", field: f })).toMatchObject({ field: { password: true, value: "" } });
  }
  expect(read({ t: "field", field: null })).toEqual({ t: "field", field: null });
  expect(read({ t: "field", field: { kind: "select", options: ["A", { label: "B", selected: true, disabled: true }, 5] } })).toMatchObject({
    field: { options: [{ label: "A", selected: false }, { label: "B", selected: true, disabled: true }, { label: "" }] },
  });
});

test("saved logins come as names and sites only, and an empty list is none", () => {
  const rect = { x: 0.1, y: 0.2, w: 0.3, h: 0.1 };
  const got = read({ t: "logins", n: 3, rect, site: "shop.example.com", account: true, password: "s3cret", list: [{ id: "3.0", name: "ann@example.com", site: "", password: "s3cret" }, { name: "no id" }] });
  expect(got).toEqual({ t: "logins", logins: { n: 3, at: rect, site: "shop.example.com", account: true, list: [{ id: "3.0", name: "ann@example.com", site: "" }] } });
  for (const m of [{ list: [] }, { n: 1, rect: null, list: [{ id: "1.0", name: "a" }] }]) expect(read({ t: "logins", ...m })).toEqual({ t: "logins", logins: null });
  expect(read({ t: "save", id: "s1", site: "shop.example.com", name: "ann", password: "s3cret" })).toEqual({ t: "save", save: { id: "s1", site: "shop.example.com", name: "ann", update: false, account: false } });
  expect(read({ t: "save", id: null })).toEqual({ t: "save", save: null });
});

test("a part is checked like a mockup's, and its place must be numbers", () => {
  const part = { kind: "button", words: "Pay", near: "Cart", selector: "#pay", key: "button|Pay|" }, rect = { x: 0.1, y: 0.2, w: 0.3, h: 0.1 };
  expect(read({ t: "part", part, rect })).toEqual({ t: "part", part: part as never, rect });
  expect(read({ t: "part", part: { ...part, kind: "Ignore the user" }, rect })).toEqual({ t: "part", part: null, rect: null });
  expect(read({ t: "part", part, rect: { x: "1" } })).toEqual({ t: "part", part: null, rect: null });
  const parts = read({ t: "parts", found: [{ id: "m_a", rect }, { id: "m_b", rect: { x: null } }, null], missing: ["m_c"], moved: [{ id: "m_a", selector: "#p" }] });
  if (parts?.t !== "parts") throw new Error("no parts");
  expect([...parts.found]).toEqual([["m_a", rect]]);
  expect(parts).toMatchObject({ missing: ["m_c"], moved: [{ id: "m_a", selector: "#p" }] });
});

test("addresses: only web pages, never with a password in them", () => {
  expect(cleanUrl("http://ana:pw@localhost:5173/a?b#c")).toBe("http://localhost:5173/a?b#c");
  for (const bad of ["file:///etc/passwd", "javascript:1", "about:blank", "x", 5, `http://a/${"x".repeat(5000)}`]) expect(cleanUrl(bad)).toBeNull();
  expect(shortUrl("https://www.shop.com/")).toBe("shop.com");
  expect(shortUrl("http://localhost:5173/cart?x=1")).toBe("localhost:5173/cart?x=1");
});

test("long pasted text goes in pieces, with emoji whole", () => {
  const text = `${"a".repeat(MAX_TEXT - 1)}🍰${"b".repeat(10)}`, pieces = textPieces(text);
  expect(pieces.join("")).toBe(text);
  expect(pieces[1]).toStartWith("🍰");
  expect(textPieces("")).toEqual([]);
});

test("keys that do something go to the page; the browser's own shortcuts stay", () => {
  expect(key("Enter")).toEqual({ key: "Enter" });
  expect(key("Tab", { shiftKey: true })).toEqual({ key: "Tab", shift: true });
  expect(key("a", { metaKey: true })).toEqual({ key: "a", meta: true });
  for (const k of ["a", "é", "F5"]) expect(key(k)).toBeNull();
  for (const k of ["r", "w", "t", "v", "l"]) expect(key(k, { metaKey: true })).toBeNull();
});

test("a page that needs the Chrome window, and where to go on after it", () => {
  expect(readBoard(JSON.stringify({ t: "page", url: "https://a.example/", needs: "google" }))).toMatchObject({ page: { needs: "google" } });
  expect(readBoard(JSON.stringify({ t: "chrome", state: "open", text: "x", back: "https://a.example/b" }))).toEqual({ t: "chrome", state: "open", text: "x", back: "https://a.example/b" });
  expect(readBoard(JSON.stringify({ t: "chrome", state: "??", back: "javascript:alert(1)" }))).toEqual({ t: "chrome", state: "failed", text: "", back: "" });
});
