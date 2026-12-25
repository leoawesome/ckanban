// The Accounts row on the Claude card: closed until asked, choosing, the switch, signing in to one more, and Remove.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { settled, until as wait } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 1280, height: 800 });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ClaudeAccounts } = await import("./ClaudeAccounts");

const soon = new Date(Date.now() + 3600_000).toISOString();
const row = (id: string, name: string, more = {}) => ({ id, name, main: false, email: `${id}@example.com`, signedIn: true, chosen: false, inUse: false, fullUntil: null, usage: null, ...more });
const main = (more = {}) => row("default", "Main account", { main: true, chosen: true, inUse: true, ...more });
let view: { accounts: ReturnType<typeof row>[]; auto: boolean; credit: boolean; canAdd: boolean };
let asked: string[];
let sent: [string, unknown][];
let saves: number;
let refuse: string | null;
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  view = { accounts: [main({ inUse: false, fullUntil: soon }), row("account-2", "Second account", { inUse: true })], auto: true, credit: true, canAdd: true };
  asked = [];
  sent = [];
  saves = 0;
  refuse = null;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.method !== "POST") { asked.push(path); return Response.json(view); }
    const body = JSON.parse(String(init.body));
    sent.push([path.replace("/api/claude-signin/", ""), body]);
    if (refuse) return Response.json({ error: refuse }, { status: 409 });
    if (path.endsWith("/start")) return Response.json({ status: {}, login: { id: 7, state: "waiting", url: "https://claude.example/sign-in", error: null, startedAt: soon, account: "account-3" } });
    if (path.endsWith("/paste")) return Response.json({ status: {}, login: { id: 7, state: "done", url: null, error: null, startedAt: soon, account: "account-3" } });
    if (path.endsWith("/choose")) view = { ...view, accounts: view.accounts.map((a) => ({ ...a, chosen: a.id === body.id })) };
    if (path.endsWith("/auto")) view = { ...view, auto: body.on };
    if (path.endsWith("/credit")) view = { ...view, credit: body.on };
    if (path.endsWith("/remove")) view = { ...view, accounts: view.accounts.filter((a) => a.id !== body.id) };
    return Response.json(view);
  }) as unknown as typeof fetch;
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const button = (name: string) => all("button").find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!;
const sw = (name: string) => all('[role="switch"]').find((s) => document.getElementById(s.getAttribute("aria-labelledby")!)?.textContent === name) as HTMLInputElement | undefined;
const ON = "Work already going keeps going past your plan's limit. This can cost extra. New tickets wait.";
const WAITS = "At the limit, work waits for the reset, then carries on.";
const MOVES = "At the limit, work moves to your other account or waits for the reset.";
/** What the Accounts row says, closed. */
const row0 = () => document.querySelector(".bset-acc")!.textContent;
const radios = () => all('[role="radio"]');
/** On the page as on the card: inside the settings form, whose submit is counted. */
const start = async (props: { startOpen?: boolean } = {}) => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement("form", { onSubmit: (e: Event) => { e.preventDefault(); saves++; } }, createElement(ClaudeAccounts, props)));
  await wait(() => asked.length);
  await settled(10);
};
const open = async () => { all(".bset-fold-head")[0].click(); await wait(() => radios().length); };

test("closed it says only Accounts and how many; opening it asks for fresh numbers", async () => {
  await start();
  expect(row0()).toBe("Accounts2");
  expect(asked).toEqual(["/api/claude-signin/accounts"]);
  await open();
  expect(asked.at(-1)).toBe("/api/claude-signin/accounts?check=1");
  expect(radios().map((r) => r.textContent)).toEqual([
    expect.stringMatching(/^Main accountdefault@example\.com.*Resets.*Full$/), expect.stringMatching(/^Second accountaccount-2@example\.com.*In use$/),
  ]);
});

test("one of two signed out: the closed row says it in place of the count, and the open switch that it can't switch", async () => {
  view = { ...view, accounts: [main(), row("account-2", "Second account", { signedIn: false })] };
  await start();
  expect(row0()).toBe("AccountsSecond account signed out");
  await open();
  expect(document.body.textContent).toContain("Can't switch now: only one account is signed in.");
  expect(all(".bset-fold-head")[0].textContent).toBe("Accounts");
  // Off, it claims nothing, so nothing is said.
  sw("Switch by itself")!.click();
  await wait(() => !sw("Switch by itself")!.checked);
  expect(document.body.textContent).not.toContain("Can't switch now");
});

test("one account: no count, no switch and nothing to remove, only Add account", async () => {
  view = { ...view, accounts: [main()] };
  await start();
  expect(row0()).toBe("Accounts");
  await open();
  expect(sw("Switch by itself")).toBeUndefined();
  expect(all("button").map((b) => b.getAttribute("aria-label")).filter(Boolean)).toEqual([]);
  expect(button("Add account")).toBeDefined();
});

test("choosing an account and the switch are saved at once, without the page's Save", async () => {
  await start();
  await open();
  radios()[1].click();
  await wait(() => radios()[1].getAttribute("aria-checked") === "true");
  radios()[1].click(); // already chosen: nothing to send
  sw("Switch by itself")!.click();
  await wait(() => !sw("Switch by itself")!.checked);
  expect(sent).toEqual([["accounts/choose", { id: "account-2" }], ["accounts/auto", { on: false }]]);
  expect(saves).toBe(0);
});

test("a signed-out account can't be chosen; it offers Sign in and Remove, and Remove asks first", async () => {
  view.accounts[1] = row("account-2", "Second account", { signedIn: false });
  await start();
  await open();
  expect(radios()[1].textContent).toContain("Signed out");
  radios()[1].click();
  await settled(10);
  expect(sent).toEqual([]);
  expect(button("Sign in to second account")).toBeDefined();
  button("Remove second account").click();
  await wait(() => document.querySelector('[role="alertdialog"]'));
  expect(sent).toEqual([]);
  refuse = "Claude is working with this account right now.";
  all('[role="alertdialog"] .btn.danger')[0].click();
  await wait(() => document.querySelector('[role="alertdialog"]')!.textContent!.includes("right now"));
  refuse = null;
  all('[role="alertdialog"] .btn.danger')[0].click();
  await wait(() => !document.querySelector('[role="alertdialog"]') && radios().length === 1);
  expect(sent.at(-1)).toEqual(["accounts/remove", { id: "account-2" }]);
});

test("Add account signs in to one more, says where to open the link, and doesn't save the settings page", async () => {
  await start();
  await open();
  button("Add account").click();
  await wait(() => document.querySelector(".cs-steps"));
  expect(sent).toEqual([["start", { account: "new" }]]);
  expect(document.querySelector(".cs-sheet")!.textContent).toContain("such as a private window");
  const field = document.querySelector<HTMLInputElement>(".cs-body input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "0123456789abcdef0123456789#state");
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settled(10);
  document.querySelector<HTMLFormElement>("form.cs-body")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await wait(() => document.querySelector(".cs-done"));
  expect(document.querySelector(".cs-done")!.textContent).toContain("The account is signed in.");
  expect(saves).toBe(0);
});

test("Use extra credit is there with one account and the row closed; it saves at once and says what happens at the limit", async () => {
  view = { ...view, accounts: [main()] };
  await start();
  expect(sw("Use extra credit")!.checked).toBe(true);
  expect(document.body.textContent).toContain(ON);
  sw("Use extra credit")!.click();
  await wait(() => !sw("Use extra credit")!.checked);
  expect(document.body.textContent).toContain(WAITS);
  expect(sent).toEqual([["accounts/credit", { on: false }]]);
  expect(saves).toBe(0);
  sw("Use extra credit")!.click();
  await wait(() => sw("Use extra credit")!.checked);
  expect(document.body.textContent).toContain(ON);
});

test("a saved off shows as off, with two accounts it says work moves, and only while it really can", async () => {
  view = { ...view, credit: false };
  await start();
  expect(sw("Use extra credit")!.checked).toBe(false);
  expect(document.body.textContent).toContain(MOVES);
  await open();
  sw("Switch by itself")!.click();
  await wait(() => !sw("Switch by itself")!.checked);
  expect(document.body.textContent).toContain(WAITS);
});

test("two accounts, one signed out: off says work waits", async () => {
  view = { ...view, credit: false, accounts: [main(), row("account-2", "Second account", { signedIn: false })] };
  await start();
  expect(document.body.textContent).toContain(WAITS);
});

test("a change that failed leaves the switch where it was", async () => {
  await start();
  refuse = "The board couldn't save it.";
  sw("Use extra credit")!.click();
  await wait(() => sent.length && !sw("Use extra credit")!.disabled);
  expect(sw("Use extra credit")!.checked).toBe(true);
});

test("before its position is known there is no switch", async () => {
  const answer = globalThis.fetch;
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(ClaudeAccounts));
  await wait(() => document.body.textContent!.includes("Use extra creditLoading"));
  expect(all('[role="switch"]')).toEqual([]);
  globalThis.fetch = answer;
});

test("opened from a teammate the list is open and has the focus", async () => {
  await start({ startOpen: true });
  await wait(() => radios().length === 2);
  expect(document.activeElement).toBe(all(".bset-fold-head")[0]);
  expect(asked.at(-1)).toBe("/api/claude-signin/accounts?check=1");
});
