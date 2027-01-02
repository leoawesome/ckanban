// The browser inside the app as the user has it: beside the chat, over a phone's screen, Look around, and a task's
// sign-in. The board's page in a Chrome, the real server, and the pages in a second Chrome of the board
// (test/fixtures/web-trial.ts). What the server alone does is in web-app.test.ts. SHOTS=<folder> keeps pictures.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome, Page, type Chrome } from "../../scripts/speedcheck/cdp";
import { CHROME, SLUG, startTrial, TRIAL_ADS, type Trial } from "../fixtures/web-trial";
import { until } from "./daemon";
import { asUser } from "./user-browser";

setDefaultTimeout(90_000);

let t: Trial;
let user: Chrome;
let profile = "";
let p: Page;
let phone = false;

const named = (name: string, within = "document") => `[...${within}.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent).trim() === ${JSON.stringify(name)} && !b.disabled && b.checkVisibility({ visibilityProperty: true }))`;
const pane = `document.querySelector("aside.chatp-web")`;
const wv = `document.querySelector(".wv")`;
const address = `document.querySelector(".wv-address input")`;
const composer = `document.querySelector(".chatp .chat-composer textarea")`;
const shown = async (what: string, ms = 15_000) => { if ((await p.waitFor(what, ms)) === null) { await shot("failed"); throw new Error(`never there: ${what}\n${await p.eval("document.body.innerText.slice(0, 900)")}`); } };
/** Once it stands still: a page that loads moves its buttons. */
const press = async (what: string) => {
  await shown(what);
  let r = (await p.rect(what))!;
  for (let i = 0, still = 0; i < 40 && still < 3; i++) {
    await Bun.sleep(50);
    const now = await p.rect(what);
    still = now && now.x === r.x && now.y === r.y ? still + 1 : 0;
    r = now ?? r;
  }
  await (phone ? p.tap(r) : p.click(r));
};
const says = (words: string) => shown(`${wv}?.innerText.includes(${JSON.stringify(words)})`);
/** The page stands there: its address, and a picture of it. */
const stands = (path: string) => shown(`document.querySelector(".wv-sheet:not([hidden])") && document.activeElement !== ${address} && ${address}.value.endsWith(${JSON.stringify(path)}) && !document.querySelector(".wv-top .spinner")`);
/** Into the address, its text selected: the app does that a frame after the press, which is late on a busy machine. */
const intoAddress = async () => { await press(address); await p.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))"); };
const go = async (path: string) => { await intoAddress(); await p.type(t.shop.url + path); await p.eval(`document.querySelector(".wv-address").requestSubmit()`); };
const shot = async (name: string) => {
  if (!process.env.SHOTS) return;
  await Bun.sleep(400);
  for (const theme of ["light", "dark"]) {
    await p.eval(`document.documentElement.dataset.theme = "${theme}"`);
    await Bun.sleep(250);
    await p.screenshot(join(process.env.SHOTS, `${name}-${theme}.png`));
  }
  await p.eval(`document.documentElement.dataset.theme = "light"`);
};
const size = async (w: number, h: number, touch: boolean) => { phone = touch; await p.size(w, h, touch); };
/** The page stood long enough for the history. */
const noted = (words: string) => until(async () => (await asUser(t.d.url, "POST", "/api/board-browsers/history", { q: words })).data.pages.some((x: any) => x.own), 15_000, "the page in the history");
const view = async () => (await t.d.api("GET", "/api/board-browsers")).data.boardBrowsers[0];
/** The window can only start after the board's Chrome gives up the profile. */
async function openWindow(button: string) {
  let pid: number | undefined;
  try {
    const lock = readlinkSync(join(t.d.home, "browsers", "everyday", "SingletonLock"));
    pid = Number(lock.match(/-(\d+)$/)?.[1]);
    if (!pid) throw new Error(`Unexpected Chrome lock: ${lock}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await press(named(button));
  if (!pid) return;
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw e;
    }
  }, 30_000, "the board's Chrome to quit");
}
/** Chrome helpers can hold the folder for 10 seconds before the 30-second restart. */
const browserBack = () => until(async () => !(await view()).plainWindow, 40_000, "the board's browser to come back");
/** Where the picture stands, and a tap on a part of the page in it. */
async function onPage(x: number, y: number) {
  const c = await p.eval(`(() => { const c = document.querySelector(".wv-sheet canvas"), r = c.getBoundingClientRect(); return { x: r.x, y: r.y, k: r.width / Number(c.dataset.width) }; })()`);
  const r = { x: c.x + x * c.k, y: c.y + y * c.k, w: 0, h: 0 };
  await (phone ? p.tap(r) : p.click(r));
}
async function part(sel: string) {
  const all = (await t.call("Target.getTargets", { filter: [{}] })).targetInfos as any[];
  const tab = all.find((x) => x.type === "other" && x.attached)!.targetId;
  const r = JSON.parse((await t.call("Runtime.evaluate", { expression: `(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`, returnByValue: true }, tab)).result.value);
  await onPage(r.x, r.y);
}
/** The task's own question for a sign-in, as its browser tools ask it. */
async function asksSignIn(): Promise<{ goesOn: Promise<any> }> {
  await t.work("/terms");
  const ask = (waitMs: number) => t.d.api("POST", "/api/board-browsers/everyday/sign-in-pause", { token: t.secret(), url: `${t.shop.url}/login`, waitMs });
  expect((await ask(0)).data.state).toBe("waiting");
  return { goesOn: ask(60_000) };
}

describe.skipIf(!CHROME)("the browser inside the app, in a real Chrome", () => {
  beforeAll(async () => {
    t = await startTrial();
    profile = mkdtempSync(join(tmpdir(), "ck-web-app-user-"));
    user = await launchChrome(CHROME!, profile);
    p = await Page.open(user);
    // Snooze PushPrompt.tsx before it can move the address field under a click.
    await p.send("Page.addScriptToEvaluateOnNewDocument", {
      source: 'try { localStorage.setItem("ckanban.pushPromptSnooze", String(Date.now() + 86_400_000)); } catch {}',
    });
    await size(1280, 800, false);
  }, 180_000);
  afterAll(async () => {
    p?.close();
    user?.proc.kill();
    await t?.stop();
    if (user) await user.proc.exited;
    if (profile) rmSync(profile, { recursive: true, force: true });
  });

  test("beside the chat: a page, the whole window, and everything back as it was", async () => {
    // A ticket stands beside the chat (without a teammate of that name the main one's chat shows).
    await p.goto(`${t.chat}/anyone/${SLUG}/${t.id}`);
    await shown(`document.querySelector(".chatp-ticket iframe")?.contentDocument?.body.innerText.includes("Cart keeps its cakes")`);
    await press(composer);
    await p.type("Half a question");
    const beside = await p.eval("location.hash");
    await shot("desk-before");

    await press(named("Browser"));
    await shown(`${pane} && ${address}`);
    // Nothing opens by itself: the board's browser wasn't even started.
    expect((await view()).state).toBe("stopped");
    expect<unknown>(await p.eval(`[...document.querySelectorAll(".chatp-mates, .chatp-side")].every((e) => !e.checkVisibility())`)).toBe(true);
    // An icon of the column under the resting mouse: its tip stays away while the user types the address.
    await Bun.sleep(600);
    expect<unknown>(await p.eval(`[...document.querySelectorAll(".rail-tip")].filter((e) => getComputedStyle(e).visibility === "visible").map((e) => e.textContent)`)).toEqual([]);
    await shot("desk-start");
    await go("/cart");
    await stands("/cart");
    await shot("desk-beside");
    const [chat, web] = await p.eval(`[".chatp-chat", ".chatp-web"].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.right]; })`);
    expect(chat[1]).toBeLessThanOrEqual(web[0]);
    expect(web[1]).toBe(1280);
    await part("#checkout");
    await stands("/checkout?token=tr1al-s3cret");
    await noted("checkout");

    await press(named("Full screen"));
    await shown(`${pane}.hasAttribute("data-full")`);
    expect<unknown>(await p.eval(`${pane}.getBoundingClientRect().width`)).toBe(1280);
    expect<unknown>(await p.eval(`getComputedStyle(${pane}).borderLeftWidth`)).toBe("0px");
    await stands("/checkout?token=tr1al-s3cret");
    await shot("desk-full");
    await p.eval("history.back()");
    await shown(`${pane} && !${pane}.hasAttribute("data-full")`);
    await press(named("Close the browser"));
    await shown(`!${pane}`);
    await shown(`document.querySelector(".chatp-mates")?.checkVisibility()`);
    expect<unknown>(await p.eval(`document.querySelector(".chatp-ticket iframe").contentDocument.body.innerText.includes("Cart keeps its cakes")`)).toBe(true);
    expect<unknown>(await p.eval(`${composer}.value`)).toBe("Half a question");
    expect<unknown>(await p.eval("location.hash")).toBe(beside);
    await until(async () => (await view()).inUse === 0, 5_000, "the browser to be free");

    // The pages of before are offered.
    await press(named("Browser"));
    // By title, or by address when the page closed before its title came.
    await shown(`/checkout/i.test(${wv}?.innerText)`);
    expect<unknown>(await p.eval(`${wv}.innerText.includes("s3cret")`)).toBe(false);
    await shot("desk-again");
    await press(named("Close the browser"));
  });

  test("Esc: twice in the page, once on the browser's bar, never from the chat; full screen goes first", async () => {
    const note = `document.querySelector(".wv-again span")?.textContent`, page = `document.querySelector(".wv-sheet canvas")`;
    await press(named("Browser"));
    await go("/cart");
    await stands("/cart");
    await press(composer);
    await p.key("Escape");
    await press(page);
    await p.key("Escape");
    await shown(`${note} === "Press Esc again to close the browser"`);
    await shot("desk-esc");
    // Too late is a first one again.
    await shown(`!${note}`);
    expect<unknown>(await p.eval(`!!${pane}`)).toBe(true);
    await p.key("Escape");
    await shown(note);
    await p.key("Escape");
    await shown(`!${pane}`);

    await press(named("Browser"));
    await go("/cart");
    await stands("/cart");
    await press(named("Full screen"));
    // While the picture resizes, its centre can be below the window. Click the visible page.
    await press(`document.querySelector(".wv-pane:has(.wv-sheet:not([hidden]) canvas)")`);
    await p.key("Escape");
    await shown(`${note} === "Press Esc again to leave full screen"`);
    await p.key("Escape");
    await shown(`${pane} && !${pane}.hasAttribute("data-full")`);
    // From the page to the bar, and closed from there at once.
    await press(page);
    await p.key("F6");
    await shown(`document.activeElement === ${address}`);
    await p.key("Escape");
    await shown(`!${pane}`);
  });

  test("Enlarge in the ticket beside the chat fills the whole window, and Esc brings the ticket back", async () => {
    await t.work("/cart");
    await p.goto("about:blank");
    await p.goto(`${t.chat}/anyone/${SLUG}/${t.id}`);
    const inside = `document.querySelector(".chatp-ticket iframe")?.contentDocument`;
    await shown(`${inside}?.querySelector(".live-tab-img")`, 25_000);
    await p.eval(`${inside}.querySelector(".live-tab-head button").click()`);
    await shown(`${inside}.querySelector(".live-view") && document.querySelector(".chatp-ticket iframe").getBoundingClientRect().width === 1280`);
    await shot("desk-enlarge");
    await p.key("Escape");
    await shown(`!${inside}.querySelector(".live-view") && document.querySelector(".chatp-ticket iframe").getBoundingClientRect().width < 700`);
    await t.rest();
  });

  test("a narrow window: the browser takes the chat's place", async () => {
    await size(1000, 700, false);
    await shown(`document.querySelector(".rail [data-browser-button]")`);
    await press(named("Browser"));
    await go("/cart");
    await stands("/cart");
    await shot("narrow");
    const r = await p.eval(`(() => { const r = ${pane}.getBoundingClientRect(); return [r.left, r.width]; })()`);
    expect(r).toEqual([56, 944]);
    expect<unknown>(await p.eval(`${composer}.checkVisibility({ visibilityProperty: true })`)).toBe(false);
    await press(named("Close the browser"));
    await shown(`${composer}.checkVisibility({ visibilityProperty: true })`);
    expect<unknown>(await p.eval(`${composer}.value`)).toBe("Half a question");
    await size(1280, 800, false);
    await shown(`document.querySelector(".chatp-foot [data-browser-button]")`);
  });

  test("Google needs the Chrome window, and the page comes back after it", async () => {
    await press(named("Browser"));
    await go("/google");
    await says("Google needs the real Chrome window");
    await shot("desk-google");
    await openWindow("Open Chrome window");
    await says("The page is open in Chrome on your");
    await shot("desk-chrome");
    await until(async () => t.windows().length === 1, 15_000, "the window");
    expect(t.windows()[0]).toContain("accounts.google.com");
    await press(named("Close that window"));
    await browserBack();
    await shown(`!document.querySelector(".wv-cover")?.innerText.includes("Chrome on your")`, 25_000);
    // Back at Google's address, which asks again: nobody signed in here.
    await says("Google needs the real Chrome window");
    await press(named("Close the browser"));
    await shown(`!${pane}`);
  });

  test("a task uses the browser: the Chrome window waits and names it, and opens at once with Open it now", async () => {
    await t.work("/terms");
    await press(named("Browser"));
    await go("/cart");
    await stands("/cart");
    const n = t.windows().length;
    await press(`[...document.querySelectorAll(".wv button")].find((b) => /Chrome window/.test(b.getAttribute("aria-label") ?? b.textContent) && b.checkVisibility())`);
    await says("The Chrome window isn't open yet");
    await says("Cart keeps its cakes after a reload");
    expect(t.windows().length).toBe(n);
    await shot("desk-waits");
    await openWindow("Open it now");
    await until(async () => t.windows().length === n + 1, 15_000, "the window");
    expect(t.windows().at(-1)).toContain("/cart");
    await says("The page is open in Chrome on your");
    expect((await view()).windowPending).toBe(false);
    // Asked again: that window, no second one.
    expect((await asUser(t.d.url, "POST", "/api/board-browsers/everyday/open-now", {})).data.opened).toBe(true);
    expect(t.windows().length).toBe(n + 1);
    await press(named("Close that window"));
    await browserBack();
    await stands("/cart");
    await press(named("Close the browser"));
    await shown(`!${pane}`);
    expect((await asUser(t.d.url, "POST", "/api/board-browsers/everyday/open-now", {})).status).toBe(409);
    expect((await t.d.api("POST", "/api/board-browsers/everyday/open-now", {})).status).toBe(403);
    await t.rest();
  });

  test("a task's sign-in from its ticket: it waits, and goes on after it", async () => {
    const { goesOn } = await asksSignIn();
    await p.goto(t.ticket);
    await press(`[...document.querySelectorAll(".sign-in-pause button")].find((b) => b.textContent === "Sign in")`);
    await stands("/login");
    await says("Tasks wait until then");
    await shot("desk-signin");
    await part("#pw");
    await Bun.sleep(300);
    await p.type("wild-garlic-7");
    await part("#in");
    await stands("/account");
    expect((await view()).plainWindow).toMatchObject({ app: true });
    await press(named("I'm signed in", wv));
    expect((await goesOn).data.state).toBe("done");
    await shown(`!${wv}`);
    await shown(`!document.querySelector(".sign-in-pause")`);
    expect((await view()).signedInByHand.map((s: any) => s.site)).toContain("localhost");
    await t.rest();
  });

  test("the switch in Browsers: Look around inside the app, or a Chrome window as before", async () => {
    await p.eval(`window.dispatchEvent(new CustomEvent("ckanban:open-browsers"))`);
    await shown(named("Look around"));
    await shot("desk-browsers");
    await press(named("Look around"));
    await shown(`${wv} && ${address}`);
    await shot("desk-look");
    await press(named("Close the browser"));
    await shown(`!${wv}`);
    await press(`document.querySelector(".bw-in-app input")`);
    await until(async () => (await view()).inApp === false, 5_000, "the switch");
    const n = t.windows().length;
    await openWindow("Sign in to a site");
    await until(async () => t.windows().length === n + 1, 15_000, "the Chrome window");
    expect<unknown>(await p.eval(`!!${wv}`)).toBe(false);
    await asUser(t.d.url, "POST", "/api/board-browsers/everyday/close", {});
    await until(async () => !(await view()).plainWindow, 20_000, "the window to close");
    await asUser(t.d.url, "PATCH", "/api/board-browsers/everyday", { inApp: true });
  });

  test("on a phone: from Menu, over the whole screen, with the way to the computer", async () => {
    await size(390, 844, true);
    await p.goto("about:blank");
    await p.goto(t.chat);
    await press(`[...document.querySelectorAll(".phone-nav button")].find((b) => b.textContent.trim().startsWith("Menu"))`);
    await shown(`[...document.querySelectorAll(".sheet-item")].some((b) => b.textContent === "Browser")`);
    await shot("phone-menu");
    await press(`[...document.querySelectorAll(".sheet-item")].find((b) => b.textContent === "Browser")`);
    await shown(`${wv} && ${address}`);
    await shot("phone-start");
    await go("/login");
    await stands("/login");
    await shot("phone-page");
    expect<unknown>(await p.eval(`(() => { const r = ${wv}.getBoundingClientRect(); return [r.width, r.height, document.documentElement.scrollWidth]; })()`)).toEqual([390, 844, 390]);
    // A task works in it: the window on the computer waits, until the user says now or stays.
    await t.work("/terms");
    await press(`[...document.querySelectorAll(".wv button")].find((b) => /^Open on your/.test(b.textContent.trim()) && b.checkVisibility())`);
    await shown(named("Open it now"));
    await shot("phone-waits");
    await press(named("Stay here"));
    await stands("/login");
    await t.rest();
    await part("#pw");
    await shown(`document.querySelector(".wv-type")`);
    await size(390, 465, true);
    await shot("phone-keyboard");
    await size(390, 844, true);
    await press(named("Cancel", `document.querySelector(".wv-type")`)).catch(() => {});
    await go("/google");
    await says("The window opens on your");
    await shot("phone-google");
    await press(named("Close the browser"));
    await shown(`!${wv}`);
    await p.eval(`window.dispatchEvent(new CustomEvent("ckanban:open-browsers"))`);
    await press(`document.querySelector(".bw-modal .auto-item")`);
    await shown(named("Look around"));
    await shot("phone-browsers");
  });
  test("part of an address finds the pages of every browser, and opens one where its login is", async () => {
    const ads = await t.another("Bakery ads", TRIAL_ADS);
    const list = `document.querySelector(".wv-found")`, row = (words: string) => `[...document.querySelectorAll(".wv-found-row")].find((b) => b.innerText.includes(${JSON.stringify(words)}))`;
    const chosen = `(${list}?.querySelector("[aria-selected=true]")?.innerText ?? "")`;
    const types = async (words: string) => { await intoAddress(); await p.type(words); };
    const enter = () => p.eval(`document.querySelector(".wv-address").requestSubmit()`);
    const start = async () => { await p.goto("about:blank"); await p.goto(t.chat); };

    await size(1280, 800, false);
    await start();
    await press(named("Browser"));
    await go("/cart");
    await stands("/cart");
    await noted("cart");
    await press(named("Close the browser"));
    await shown(`!${pane}`);
    await press(named("Browser"));
    // The last pages by day, from the app and then Chrome's; not the sign-in page that was open.
    await shown(`${row("Threads")} && document.querySelector(".wv-day h4")?.textContent === "Today"`);
    expect<unknown>(await p.eval(`/\\/login|s3cret/.test(${wv}.innerText)`)).toBe(false);
    await shot("history-start");
    await types("ads");
    await shown(`${chosen}.includes("app-ads.localhost") && ${chosen}.includes("in Bakery ads")`);
    expect<unknown>(await p.eval(`${list}.innerText.includes("Threads")`)).toBe(false);
    expect<unknown>(await p.eval(`${list}.innerText.includes("Search Google for “ads”")`)).toBe(true);
    await shot("history-ads");
    // Escape closes the list, and not the browser.
    await p.key("Escape");
    await shown(`!${list} && ${pane}`);
    // At once, before the list came.
    await types("ads");
    await enter();
    await shown(`document.querySelector(".wv-sheet:not([hidden])") && ${address}.value.startsWith("app-ads.localhost") && document.querySelector(".wv-named")?.textContent === "Bakery ads"`, 30_000);
    await shot("history-other");
    expect((await t.d.api("GET", "/api/board-browsers")).data.boardBrowsers.find((b: any) => b.id === ads).state).not.toBe("stopped");
    await noted("app-ads");
    // From the app's own history now (Chrome starts a new file in place of the made-up one). Words that the site's name
    // doesn't hold open no page by themselves.
    await types("bakery");
    await shown(`${list}?.innerText.includes("Bakery Ads")`);
    expect<unknown>(await p.eval(chosen)).toBe("");
    await p.key("ArrowDown");
    await shown(`${chosen}.includes("Bakery Ads")`);
    await p.key("Escape");
    await press(named("Close the browser"));
    await shown(`!${pane}`);

    await size(390, 844, true);
    await start();
    await press(`[...document.querySelectorAll(".phone-nav button")].find((b) => b.textContent.trim().startsWith("Menu"))`);
    await press(`[...document.querySelectorAll(".sheet-item")].find((b) => b.textContent === "Browser")`);
    await shown(row("Bakery Ads"));
    await shot("history-phone-start");
    await types("ads");
    await size(390, 465, true);
    await shown(`${chosen}.includes("app-ads.localhost")`);
    await shot("history-phone-keyboard");
    expect<unknown>(await p.eval(`[...document.querySelectorAll(".wv-found-row")].every((b) => b.getBoundingClientRect().height >= 44) && document.documentElement.scrollWidth`)).toBe(390);
    await press(`${list}.querySelector("[aria-selected=true]")`);
    await size(390, 844, true);
    await shown(`document.querySelector(".wv-sheet:not([hidden])") && ${address}.value.startsWith("app-ads.localhost")`, 30_000);
    await shot("history-phone-page");
    await press(named("Close the browser"));
    await shown(`!${wv}`);
  });
  test("Open in: a new address opens in the browser picked for it, on a phone and beside the chat", async () => {
    const chip = (name: string) => `[...document.querySelectorAll(".wv-chips button")].find((b) => b.textContent === ${JSON.stringify(name)})`;
    const picked = `[...document.querySelectorAll(".wv-chips [aria-pressed=true]")].map((b) => b.textContent).join()`;
    /** Where the board says the page was visited, not what the address shows. */
    const visitedIn = (path: string) => until(async () => (await asUser(t.d.url, "POST", "/api/board-browsers/history", { q: path })).data.pages.find((x: any) => x.own && x.url.includes(path))?.browserName, 15_000, "the page in the history");
    const more = ["Personal", "Studio orders", "Market stall"];
    for (const name of more) expect((await asUser(t.d.url, "POST", "/api/board-browsers", { name })).status).toBeLessThan(300);
    const usual = (await view()).name;
    const onScreen = (what: string) => p.eval(`(() => { const r = ${what}.getBoundingClientRect(), e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return e === ${what}; })()`);
    const menu = async () => {
      await press(`[...document.querySelectorAll(".phone-nav button")].find((b) => b.textContent.trim().startsWith("Menu"))`);
      await press(`[...document.querySelectorAll(".sheet-item")].find((b) => b.textContent === "Browser")`);
      await shown(`${picked} === ${JSON.stringify(usual)}`);
    };

    await size(390, 844, true);
    await p.goto("about:blank");
    await p.goto(t.chat);
    await menu();
    await shown(`document.querySelector(".wv-day")`);
    await shot("open-in-phone");
    await intoAddress();
    await p.type(`${t.shop.url}/members`);
    await size(390, 465, true);
    await press(chip("Personal"));
    await shown(`${picked} === "Personal"`);
    expect<unknown>(await p.eval(`[document.activeElement === ${address}, ${address}.value.endsWith("/members"), ${address}.selectionStart === ${address}.value.length, document.documentElement.scrollWidth, document.querySelector(".wv-chips").scrollWidth > 390]`)).toEqual([true, true, true, 390, true]);
    expect<unknown>(await onScreen(chip("Personal"))).toBe(true);
    await shot("open-in-phone-keyboard");
    await p.eval(`document.querySelector(".wv-address").requestSubmit()`);
    await size(390, 844, true);
    await shown(`document.querySelector(".wv-sheet:not([hidden])") && document.querySelector(".wv-named")?.textContent === "Personal" && !document.querySelector(".wv-chips")`, 30_000);
    expect(await visitedIn("members")).toBe("Personal");
    await shot("open-in-phone-page");
    await press(named("Close the browser"));
    await shown(`!${wv}`);
    await menu();
    // The list of pages found leaves the row in sight.
    await intoAddress();
    await p.type("ads");
    await size(390, 465, true);
    await shown(`document.querySelector(".wv-found")`);
    await press(chip("Personal"));
    await shown(`${picked} === "Personal" && document.querySelector(".wv-found")`);
    expect<unknown>(await onScreen(chip("Personal"))).toBe(true);
    await shot("open-in-phone-found");
    await size(390, 844, true);
    await press(named("Close the browser"));
    await shown(`!${wv}`);

    await size(1280, 800, false);
    await p.goto("about:blank");
    await p.goto(t.chat);
    await press(named("Browser"));
    await shown(`${picked} === ${JSON.stringify(usual)} && document.querySelector(".wv-day")`);
    await shot("open-in-desk");
    await p.type(`${t.shop.url}/show`);
    await press(chip("Personal"));
    await shown(`${picked} === "Personal" && document.activeElement === ${address}`);
    await p.eval(`document.querySelector(".wv-address").requestSubmit()`);
    await shown(`document.querySelector(".wv-sheet:not([hidden])") && document.querySelector(".wv-named")?.textContent === "Personal"`, 30_000);
    expect(await visitedIn("show")).toBe("Personal");
    await press(named("Close the browser"));
    await shown(`!${pane}`);
  });
  test("no page error on the way", () => { expect(p.takeErrors().filter((e) => !/favicon|404/.test(e))).toEqual([]); });
});
