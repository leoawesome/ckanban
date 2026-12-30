// Saved logins in the browser inside the app: the list at the field, filling one, and "Save password?" (contracts/api.md,
// "Saved logins"). A real Chrome with a throwaway profile and made-up logins (test/fixtures/web-trial.ts): first what the
// server says to the window and does in the page, then the window itself at a computer's and a phone's size.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome, Page, type Chrome } from "../../scripts/speedcheck/cdp";
import { CHROME, LOGINS, SLUG, startTrial, type Trial } from "../fixtures/web-trial";
import { until } from "./daemon";
import { webUser, type Heard, type WebUser } from "./web-user";

setDefaultTimeout(60_000);

const [ONE, TWO, NEW] = Object.keys(LOGINS) as (keyof typeof LOGINS)[];
const CHANGED = "tr1al-pass-changed";
const SECRETS = [...Object.values(LOGINS), CHANGED];
const VIEW = { w: 800, h: 700, dpr: 1, phone: false };

let t: Trial;
/** Everything the server said to a window, without the pictures. */
const said: string[] = [];
/** Every tab that ever showed in the browser's list, by address: looked at all the time. */
const seenTabs = new Set<string>();
let watching = true;

const targets = async () => (await t.call("Target.getTargets", { filter: [{}] })).targetInfos as any[];
const userTab = () => until(async () => (await targets()).find((x) => x.type === "other" && x.attached && x.url.startsWith("http"))?.targetId as string, 10_000, "the user's tab");
const look = async (js: string, tab: string) => (await t.call("Runtime.evaluate", { expression: js, returnByValue: true }, tab)).result?.value;
const values = async (tab: string) => JSON.parse(await look(`JSON.stringify([user?.value, window.pw?.value])`, tab)) as string[];

describe.skipIf(!CHROME)("saved logins in the user's own browser", () => {
  beforeAll(async () => {
    t = await startTrial();
  }, 180_000);
  afterAll(async () => {
    watching = false;
    await t?.stop();
  });

  // ---- the server
  async function visit(url: string, title: string): Promise<WebUser> {
    const w = webUser(t.d.url, `/api/profiles/${SLUG}/tickets/${t.id}/web`);
    w.send({ t: "start", url, ...VIEW });
    await w.until("the page", (m) => m.t === "page" && m.title === title && !m.loading, 15_000);
    await w.until("a picture", (m) => m.t === "picture");
    return w;
  }
  const end = async (w: WebUser) => {
    said.push(...w.heard.filter((m) => m.t !== "picture").map((m) => JSON.stringify(m)));
    w.send({ t: "end" });
    await until(async () => !(await targets()).some((x) => x.type === "other" && x.attached), 10_000, "the tab to close");
    await w.cut();
  };
  const tap = async (w: WebUser, sel: string, tab: string) => {
    const r = JSON.parse(await look(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`, tab));
    w.mark();
    w.send({ t: "tap", x: r[0] / VIEW.w, y: r[1] / VIEW.h });
  };
  const list = (m: Heard) => m.t === "logins" && m.list.length > 0;
  const noList = async (w: WebUser, ms = 1_500) => { await Bun.sleep(ms); expect(w.heard.filter(list)).toEqual([]); };

  test("both logins are offered at the field, and the picked one is filled in and signs in", async () => {
    await visit(`${t.shop.url}/cart`, "Your cart").then(end);
    await t.saveLogins();
    void (async () => {
      while (watching) {
        for (const x of (await targets().catch(() => [])) ?? []) if (x.type === "page") seenTabs.add(x.url);
        await Bun.sleep(5);
      }
    })();
    const w = await visit(`${t.shop.url}/members`, "Members");
    const tab = await userTab();
    // Nothing before the user goes to a field.
    await noList(w);
    await tap(w, "#user", tab);
    const m = await w.until("the list", list);
    expect(m).toMatchObject({ site: new URL(t.shop.url).host, account: false });
    expect(m.list.map((l: any) => l.name).sort()).toEqual([ONE, TWO].sort());
    expect(Object.keys(m.list[0]).sort()).toEqual(["id", "name", "site"]);
    const box = JSON.parse(await look(`JSON.stringify(user.getBoundingClientRect())`, tab));
    expect(Math.abs(m.rect.x * VIEW.w - box.x)).toBeLessThan(1);
    expect(Math.abs(m.rect.y * VIEW.h - box.y)).toBeLessThan(1);

    const pages = (await targets()).filter((x) => x.type === "page").length;
    w.send({ t: "login", id: m.list.find((l: any) => l.name === TWO).id });
    await until(async () => (await values(tab))[1] === LOGINS[TWO], 10_000, "the login to be filled in");
    expect(await values(tab)).toEqual([TWO, LOGINS[TWO]]);
    // The form wasn't sent, the helper tab is gone, and the password stays in the page.
    expect(await look("location.pathname", tab)).toBe("/members");
    expect((await targets()).filter((x) => x.type === "page").length).toBe(pages);
    await tap(w, "#in", tab);
    await w.until("the page behind the login", (m) => m.t === "page" && m.title === "Welcome back");
    // It is saved already: no question.
    await Bun.sleep(4_000);
    expect(w.heard.filter((m) => m.t === "save" && m.id)).toEqual([]);
    await end(w);
  });

  test("name and password on two pages", async () => {
    const w = await visit(`${t.shop.url}/step`, "Step one");
    const tab = await userTab();
    await tap(w, "#user", tab);
    const a = await w.until("the list", list);
    w.send({ t: "login", id: a.list.find((l: any) => l.name === ONE).id });
    await until(async () => (await look("user.value", tab)) === ONE, 10_000, "the name");
    await tap(w, "#in", tab);
    await w.until("the second page", (m) => m.t === "page" && m.title === "Step two" && !m.loading);
    await tap(w, "#pw", tab);
    const b = await w.until("the list again", list);
    w.send({ t: "login", id: b.list.find((l: any) => l.name === ONE).id });
    await until(async () => (await look("pw.value", tab)) === LOGINS[ONE], 10_000, "the password");
    await tap(w, "#in", tab);
    await w.until("the page behind the login", (m) => m.t === "page" && m.title === "Welcome back");
    await end(w);
  });

  test("another site gets nothing: no list on its page, none in a frame of the shop's, and no old list fills it", async () => {
    // The same shop under another address.
    const other = t.shop.url.replace("localhost", "127.0.0.1");
    const w = await visit(`${other}/members`, "Members");
    const tab = await userTab();
    await tap(w, "#user", tab);
    await noList(w);
    w.send({ t: "go", url: `${other}/framed` });
    await w.until("the page with the frame", (m) => m.t === "page" && m.title === "Framed" && !m.loading);
    await Bun.sleep(700);
    // Its email field, in the frame.
    const f = JSON.parse(await look(`JSON.stringify(f.getBoundingClientRect())`, tab));
    for (const y of [205, 215, 225, 240]) {
      w.mark();
      w.send({ t: "tap", x: (f.x + 100) / VIEW.w, y: (f.y + y) / VIEW.h });
      if (await w.until("the field in the frame", (m) => m.t === "field" && m.field?.kind === "email", 1_200).then(() => true, () => false)) break;
    }
    expect(w.heard.filter((m) => m.t === "field").at(-1)!.field?.kind).toBe("email");
    await noList(w);

    // A list from the shop, picked once the page is another site's; and picks nobody was offered.
    w.send({ t: "go", url: `${t.shop.url}/members` });
    await until(async () => (await look("location.href", tab)) === `${t.shop.url}/members`, 10_000, "the shop");
    await Bun.sleep(500);
    await tap(w, "#pw", tab);
    const m = await w.until("the list", list);
    await look(`location.href = ${JSON.stringify(`${other}/members`)}`, tab);
    w.send({ t: "login", id: m.list[0].id });
    for (const id of ["1.0", "99.0", "x", `${m.n}.99`, null]) w.send({ t: "login", id });
    await until(async () => (await look("location.href", tab)) === `${other}/members`, 10_000, "the other site");
    await Bun.sleep(1_500);
    expect((await values(tab)).join("")).toBe("");
    await end(w);
  });

  test("a new login brings the question, a wrong one doesn't, and after Save it is offered", async () => {
    const w = await visit(`${t.shop.url}/members`, "Members");
    const tab = await userTab();
    const write = async (sel: string, text: string) => { await tap(w, sel, tab); await w.until("the field", (m) => m.t === "field" && !!m.field); w.send({ t: "fill", text }); await until(async () => (await look(`document.querySelector(${JSON.stringify(sel)}).value`, tab)) === text, 5_000, "the words"); };
    await write("#user", NEW);
    await write("#pw", "not-it");
    w.mark();
    w.send({ t: "key", key: "Enter" });
    await until(async () => (await look("location.search", tab)) === "?wrong=1", 5_000, "the refusal");
    await Bun.sleep(3_500);
    expect(w.heard.filter((m) => m.t === "save" && m.id)).toEqual([]);

    await write("#user", NEW);
    await write("#pw", LOGINS[NEW]);
    w.mark();
    w.send({ t: "key", key: "Enter" });
    const q = await w.until("the question", (m) => m.t === "save" && !!m.id, 15_000);
    expect(q).toMatchObject({ site: new URL(t.shop.url).host, name: NEW, update: false, account: false });
    expect(Object.keys(q).filter((k) => k !== "at").sort()).toEqual(["account", "id", "name", "site", "t", "update"]);
    w.send({ t: "save", id: q.id, do: "save" });
    await w.until("the word that it is saved", (m) => m.t === "note" && m.text === "Password saved.", 10_000);
    w.send({ t: "go", url: `${t.shop.url}/members` });
    await until(async () => (await look("location.pathname", tab)) === "/members", 10_000, "the login page");
    await Bun.sleep(500);
    await tap(w, "#user", tab);
    const m = await w.until("the list with three", (m) => list(m) && m.list.length === 3);
    w.send({ t: "login", id: m.list.find((l: any) => l.name === NEW).id });
    await until(async () => (await values(tab))[1] === LOGINS[NEW], 10_000, "the new login");
    await end(w);
  });

  test("a changed password is offered as an update; Never for this site is remembered", async () => {
    // The shop takes it now, and Chrome still has the old one.
    const old = LOGINS[ONE];
    (LOGINS as any)[ONE] = CHANGED;
    const signIn = async (name: string, password: string) => {
      const w = await visit(`${t.shop.url}/members`, "Members");
      const tab = await userTab();
      for (const [sel, text] of [["#user", name], ["#pw", password]] as const) {
        await tap(w, sel, tab);
        await w.until("the field", (m) => m.t === "field" && !!m.field);
        w.send({ t: "fill", text });
        await until(async () => (await look(`document.querySelector("${sel}").value`, tab)) === text, 5_000, "the words");
      }
      await tap(w, "#in", tab);
      await w.until("the page behind the login", (m) => m.t === "page" && m.title === "Welcome back");
      return w;
    };
    const a = await signIn(ONE, CHANGED);
    const q = await a.until("the question", (m) => m.t === "save" && !!m.id, 15_000);
    expect(q).toMatchObject({ name: ONE, update: true });
    a.send({ t: "save", id: q.id, do: "save" });
    await a.until("the word that it is saved", (m) => m.t === "note" && m.text === "Password updated.", 10_000);
    await end(a);
    // By hand and the same as the saved one: nothing to ask.
    const b = await signIn(ONE, CHANGED);
    await Bun.sleep(5_000);
    expect(b.heard.filter((m) => m.t === "save" && m.id)).toEqual([]);
    await end(b);

    (LOGINS as any)["ann@example.com"] = "tr1al-pass-ann";
    SECRETS.push("tr1al-pass-ann");
    const c = await signIn("ann@example.com", "tr1al-pass-ann");
    const n = await c.until("the question", (m) => m.t === "save" && !!m.id, 15_000);
    c.send({ t: "save", id: n.id, do: "never" });
    await c.until("the word", (m) => m.t === "note");
    await end(c);
    const e = await signIn("ann@example.com", "tr1al-pass-ann");
    await Bun.sleep(5_000);
    expect(e.heard.filter((m) => m.t === "save" && m.id)).toEqual([]);
    await end(e);
    (LOGINS as any)[ONE] = old;
    rmSync(join(t.d.home, "browsers", "everyday", "ckanban-never-save.json"));
  });

  test("a login in a page's own parts: the list fits it, and a refused sign-in on the same page asks nothing", async () => {
    const w = await visit(`${t.shop.url}/parts`, "Parts");
    const tab = await userTab();
    const inside = (sel: string) => `document.querySelector("shop-login").shadowRoot.querySelector("${sel}")`;
    const press = async (sel: string) => {
      const r = JSON.parse(await look(`(() => { const r = ${inside(sel)}.getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`, tab));
      w.mark();
      w.send({ t: "tap", x: r[0] / VIEW.w, y: r[1] / VIEW.h });
    };
    await press("#user");
    expect((await w.until("the list", list)).list.map((l: any) => l.name)).toContain(ONE);
    for (const [sel, text] of [["#user", ONE], ["#pw", "not-it"]] as const) {
      await press(sel);
      await w.until("the field", (m) => m.t === "field" && !!m.field);
      w.send({ t: "fill", text });
      await until(async () => (await look(`${inside(sel)}.value`, tab)) === text, 5_000, "the words");
    }
    await press("#in");
    await until(async () => (await look("no.textContent", tab)) === "Wrong password", 5_000, "the refusal");
    await Bun.sleep(7_000);
    expect(w.heard.filter((m) => m.t === "save" && m.id)).toEqual([]);
    await end(w);
  });

  test("a password the page shows in another field stays in the page, and a helper tab left behind is closed", async () => {
    await t.call("Target.createTarget", { url: "about:blank#ckanban-fill", background: true });
    const w = await visit(`${t.shop.url}/show`, "Show");
    const tab = await userTab();
    await tap(w, "#pw", tab);
    const m = await w.until("the list", list);
    w.send({ t: "login", id: m.list.find((l: any) => l.name === TWO).id });
    await until(async () => (await look("pw.value", tab)) === LOGINS[TWO], 10_000, "the login to be filled in");
    await until(async () => !(await targets()).some((x) => x.url.includes("ckanban-fill")), 5_000, "the old helper tab to go");
    await tap(w, "#eye", tab);
    const f = await w.until("the field that shows it", (m) => m.t === "field" && m.field?.label === "Shown");
    expect(f.field).toMatchObject({ password: true, value: "" });
    // Also once the user changes it there.
    w.mark();
    w.send({ t: "text", text: "x" });
    await Bun.sleep(1_200);
    expect(w.heard.filter((m) => m.t === "field" && m.field?.value)).toEqual([]);
    await end(w);
  });

  // ---- the window
  describe("in the window", () => {
    let user: Chrome, p: Page, profile = "";
    beforeAll(async () => {
      profile = mkdtempSync(join(tmpdir(), "ck-web-user-"));
      user = await launchChrome(CHROME!, profile);
      p = await Page.open(user);
    });
    afterAll(async () => {
      p?.close();
      user?.proc.kill();
      if (user) await user.proc.exited;
      if (profile) rmSync(profile, { recursive: true, force: true });
    });
    const shown = async (what: string, ms = 15_000) => { if ((await p.waitFor(what, ms)) === null) throw new Error(`never there: ${what}\n${await p.eval("document.body.innerText.slice(0, 900)")}`); };
    const press = async (what: string) => { await shown(what); await p.click((await p.rect(what))!); };
    const row = (name: string) => `[...document.querySelectorAll(".wv-login")].find((r) => r.textContent.includes(${JSON.stringify(name)}))`;

    for (const phone of [false, true]) {
      test(`pick a login and sign in, ${phone ? "on a phone" : "on a computer"}`, async () => {
        await p.size(phone ? 390 : 1280, phone ? 844 : 800, phone);
        await p.goto("about:blank");
        await p.goto(t.ticket);
        await press(`[...document.querySelectorAll("[role=tab]")].find((b) => b.textContent.trim().startsWith("Outputs"))`);
        await press(`[...document.querySelectorAll(".wv-pages .link-row")].find((r) => r.textContent.includes("/cart"))?.querySelector("button")`);
        await shown(`document.querySelector(".wv-sheet:not([hidden])")`);
        const tab = await userTab();
        await look(`location.href = "/members"`, tab);
        await until(async () => (await look("document.title", tab)) === "Members", 10_000, "the login page");
        await Bun.sleep(700);
        const click = async (sel: string) => {
          const r = JSON.parse(await look(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`, tab));
          const c = await p.eval(`(() => { const c = document.querySelector(".wv-sheet canvas"), r = c.getBoundingClientRect(); return { x: r.x, y: r.y, k: r.width / Number(c.dataset.width) }; })()`);
          const at = { x: c.x + r.x * c.k, y: c.y + r.y * c.k, w: 0, h: 0 };
          await (phone ? p.tap(at) : p.click(at));
        };
        await click("#user");
        await shown(row(ONE));
        await shown(row(TWO));
        // The page itself has no such list.
        expect(await look("document.body.innerHTML.includes('sam@example.com')", tab)).toBe(false);
        // Escape closes the list, and nothing else.
        await p.key("Escape");
        await shown(`!document.querySelector(".wv-logins")`);
        expect(Boolean(await p.eval(`!!document.querySelector(".wv")`))).toBe(true);
        if (phone) {
          await shown(`document.querySelector(".wv-type")`);
          await p.key("Escape");
        }
        await click("#user");
        await shown(row(TWO));
        if (phone) {
          // Right above the box, inside the screen.
          const [l, b] = [(await p.rect(`document.querySelector(".wv-logins")`))!, (await p.rect(`document.querySelector(".wv-type")`))!];
          expect(Math.abs(l.y + l.h / 2 - (b.y - b.h / 2))).toBeLessThan(2);
          await p.tap((await p.rect(row(TWO)))!);
        } else {
          // By keyboard: down to the one that is wanted.
          for (let i = 0; i < 3 && !(await p.eval(`${row(TWO)}.getAttribute("aria-selected") === "true"`)); i++) { await p.key("ArrowDown"); await Bun.sleep(100); }
          await p.key("Enter");
        }
        await until(async () => (await values(tab))[1] === LOGINS[TWO], 10_000, "the login to be filled in");
        await shown(`!document.querySelector(".wv-logins")`);
        expect(await p.eval<string>("document.documentElement.outerHTML")).not.toContain(LOGINS[TWO]);
        await Bun.sleep(400);
        await click("#in");
        await until(async () => (await look("document.title", tab)) === "Welcome back", 10_000, "the page behind the login");
        await press(`document.querySelector('[aria-label="Close the browser"]')`);
        await shown(`!document.querySelector(".wv")`);
        expect(p.takeErrors()).toEqual([]);
      });
    }
  });

  test("no password in anything the board said, logged or wrote, and no list of tabs had the helper", async () => {
    watching = false;
    expect(said.length).toBeGreaterThan(20);
    for (const s of SECRETS) {
      expect(said.filter((m) => m.includes(s))).toEqual([]);
      expect(t.d.log()).not.toContain(s);
      // Chrome's own profile keeps them, locked, as in any Chrome; the board's files in the browser's folder count.
      const files = (readdirSync(t.d.home, { recursive: true }) as string[]).filter((f) => !/^browsers\/[^/]+\/(?!ckanban-)/.test(f));
      const holds = files.filter((f) => statSync(join(t.d.home, f), { throwIfNoEntry: false })?.isFile() && readFileSync(join(t.d.home, f)).includes(s));
      expect(holds).toEqual([]);
    }
    // The raw list of Chrome does show it for a moment, always under the address that the board's own lists leave out.
    const helpers = [...seenTabs].filter((u) => u.includes("ckanban-fill"));
    for (const u of helpers) expect(u === "about:blank#ckanban-fill" || u.endsWith("/.ckanban-fill")).toBe(true);
    expect((await targets()).filter((x) => x.url.includes("ckanban-fill"))).toEqual([]);
  });
});
