import { expect, test } from "bun:test";
import type { ShareMessage } from "../../lib/api/types/share";
import { entryMessages, linkParts, needsOlder, sharedFile, shareRows, withPictures } from "./shareRows";
import { addressee, autoText, changes, needsOwner, sendLabel, whyWaits, barText, finishText, howLong, lastHere, nameList, removedText, sendWords, sendableHere, shortList, stopText } from "./shareText";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const who = (...n: string[]) => ({ people: n.map((name) => ({ name })) as any, quiet: false });

test("Remove says so when newcomers have to ask from now on", () => {
  expect([removedText("Maya", true), removedText("Maya", false)]).toEqual(["Maya can't open this ticket any more", "Maya is out. Newcomers now wait until you let them in."]);
});

test("names and times read as words", () => {
  expect([nameList([]), nameList(["Maya"]), nameList(["Maya", "Tom"]), nameList(["Maya", "Tom", "Sam"])]).toEqual(["", "Maya", "Maya and Tom", "Maya, Tom and Sam"]);
  expect(shortList(["Maya", "Tom", "Sam"])).toBe("3 people");
  expect([0, 20, 119, 1440, 4000].map((m) => howLong(ago(m), NOW))).toEqual(["now", "20 min", "1h", "1 day", "2 days"]);
  expect(lastHere({ here: true, lastAt: null }, NOW)).toBe("Here now");
  expect(lastHere({ here: false, lastAt: ago(200) }, NOW)).toBe("Last here 3h ago");
});

test("the bar says who, how many tickets, and asks after a quiet day", () => {
  expect(barText([who("Maya")], true, false)).toBe("You're sharing this ticket with Maya");
  expect(barText([who("Maya")], false, true)).toBe("Shared with Maya");
  expect(barText([who("Maya"), who("Tom", "Maya")], false, false)).toBe("You're sharing 2 tickets with Maya and Tom");
  expect(barText([who()], false, false)).toBe("The link to a ticket is open. Nobody is in yet.");
  expect(barText([{ ...who("Maya"), quiet: true }], false, true)).toBe("Still sharing with Maya?");
});

test("the questions before sharing ends name who loses access", () => {
  expect(stopText(["Maya"])).toBe("Maya loses access at once and the link stops working. The chat stays as it is.");
  expect(stopText([])).toBe("The link stops working. The chat stays as it is.");
  expect(finishText(["Maya", "Tom"])).toBe("Sharing ends too: Maya and Tom lose access and the link stops working.");
});

test("a message for one person starts with their whole name", () => {
  const people = [{ name: "Ann" }, { name: "Ann Lee" }];
  expect(addressee("@ann lee hi", people)?.name).toBe("Ann Lee");
  expect(addressee("  @Ann, hi", people)?.name).toBe("Ann");
  expect(addressee("@Annette hi", people)).toBeNull();
  expect(addressee("hi @Ann", people)).toBeNull();
  expect(["@ann/app.ts is broken", "@ann.ts", "@ann-2"].map((x) => addressee(x, people))).toEqual([null, null, null]);
  expect(addressee("@Ann. Look", people)?.name).toBe("Ann");
});

test("a checked message waits for the user only once the check says so, with its reason", () => {
  const c = (state: ShareMessage["state"], check?: ShareMessage["check"]) => ({ state, check });
  expect([c("waiting"), c("waiting", { state: "checking" }), c("waiting", { state: "ask" }), c("waiting", { state: "fine" }), c("counting", { state: "fine" })].map(needsOwner)).toEqual([true, false, true, true, false]);
  expect([c("waiting", { state: "ask", why: "it asks to delete orders" }), c("waiting", { state: "ask" }), c("waiting"), c("sent", { state: "ask", why: "x" })].map(whyWaits)).toEqual(["Waits for you: it asks to delete orders", "Waits for you", null, null]);
  expect([autoText("Maya", true, "@pip"), autoText("Tom", false, "@pip")]).toEqual(["Maya works with @pip directly. Only risky messages, and changes to what you decided, wait for you.", "You send each of Tom's messages yourself."]);
});

test("a message that changes a decision shows both sides and its own button", () => {
  const check = { state: "ask", why: "it changes what you decided", decided: "No prices", wants: "All prices" } as const;
  expect(changes({ state: "waiting", check })).toEqual({ decided: "No prices", wants: "All prices" });
  // One side alone, or sent already: like any other.
  expect([changes({ state: "waiting", check: { ...check, wants: null } }), changes({ state: "sent", check }), changes({ state: "waiting" })]).toEqual([null, null, null]);
  const one = { state: "waiting", check } as const;
  expect([[one], [one, one], [{ state: "waiting" } as const]].map((l) => sendLabel(l, "@pip"))).toEqual(["Yes, change it", "Send both to @pip", "Send to @pip"]);
});

const m = (id: string, more: Partial<ShareMessage> = {}): ShareMessage => ({ id, at: ago(5), version: 1, from: "p1", name: "Maya", color: 0, text: "x", files: [], to: "ai", state: "waiting", ...more });
test("a card sends only what it shows in full", () => {
  expect(sendableHere([m("a"), m("b")])).toHaveLength(2);
  for (const no of [[], [m("a"), m("b"), m("c")], [m("a", { text: "x".repeat(281) })], [m("a", { text: "\n".repeat(8) })], [m("a", { files: ["/api/attachments/a.png"] })]]) expect(sendableHere(no)).toBeNull();
  expect([1, 2, 3].map((n) => sendWords(n, "@pip"))).toEqual(["Send to @pip", "Send both to @pip", "Send all 3 to @pip"]);
});

test("a message the conversation holds is drawn there, once; the last that waits has the button for all", () => {
  const list = [m("a", { state: "sent", at: ago(30) }), m("b", { at: ago(9) }), m("c", { at: ago(8) })];
  const entries = [{ at: ago(20), share: { ids: ["a"] } }];
  const rows = shareRows(list, entries, [{ id: "p1", name: "Maya", since: ago(40) }], true);
  expect(rows.map((r) => (r.kind === "joined" ? `${r.name} let ${r.let}` : `${r.m.id}${r.all ? ` all ${r.all.length}` : ""}`))).toEqual(["Maya let true", "b", "c all 2"]);
  expect(entryMessages(entries[0], list)?.map((x) => x.id)).toEqual(["a"]);
  // Not loaded: the entry's own text, and the page before is asked for.
  expect(entryMessages(entries[0], list.slice(1))).toBeNull();
  expect(needsOlder(list.slice(1), entries)).toBe(true);
  expect(needsOlder(list, entries)).toBe(false);
});

test("in a person's text only web links mean something", () => {
  expect(linkParts("see (https://a.example/x_(y)). ok")).toEqual([{ text: "see (" }, { text: "https://a.example/x_(y)", href: "https://a.example/x_(y)" }, { text: "). ok" }]);
  for (const t of ["javascript:alert(1)", "<img src=x>", "[a](javascript:alert(1))", "data:text/html,x", "http://"]) expect(linkParts(t).some((p) => p.href)).toBe(false);
});

test("a message's file is one this board keeps, never another address", () => {
  expect(sharedFile("/api/attachments/ab.png")).toEqual({ href: "/api/attachments/ab.png", name: "Picture", picture: true });
  expect(sharedFile("/api/attachments/ab.pdf?name=menu%20new.pdf")).toEqual({ href: "/api/attachments/ab.pdf?name=menu%20new.pdf", name: "menu new.pdf", picture: false });
  for (const l of ["https://evil.example/a.png", "//evil.example/api/attachments/a.png", "/api/attachments/../state", "/api/attachments/a/b.png", "javascript:x"]) expect(sharedFile(l)).toBeNull();
});

test("a form's answers with a picture are read in the ticket first, where each picture stands after its words", () => {
  const src = `/api/attachments/${"a".repeat(32)}.png`;
  const text = `My answers:\n- Which? → this\n  ![image](${src})\n- Where? → here`;
  expect(sendableHere([{ name: "Maya", text, files: [] }])).toBeNull();
  expect(withPictures(text)).toEqual(["My answers:\n- Which? → this", [src], "- Where? → here"]);
  expect(withPictures("a\n\n b ")).toEqual(["a\n\n b "]);
});
