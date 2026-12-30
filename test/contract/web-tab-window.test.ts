// The browser on a ticket as the user has it: the board's page in a Chrome, the real server, and the page itself in a
// second Chrome of the board (test/fixtures/web-trial.ts). What the server alone does is in web-tab.test.ts.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome, Page, type Chrome } from "../../scripts/speedcheck/cdp";
import { CHROME, SECRET, SLUG, startTrial, type Trial } from "../fixtures/web-trial";
import { until } from "./daemon";

setDefaultTimeout(90_000);

let t: Trial;
let user: Chrome;
let profile = "";
let p: Page;
/** The user's tab in the board's browser. */
let tab = "";

const button = (name: string) => `[...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent).trim() === ${JSON.stringify(name)} && !b.disabled)`;
const outputs = `[...document.querySelectorAll("[role=tab]")].find((b) => b.textContent.trim().startsWith("Outputs"))`;
const drawn = `document.querySelector(".wv-sheet:not([hidden])")`;
const shown = async (what: string, ms = 15_000) => { if ((await p.waitFor(what, ms)) === null) throw new Error(`never there: ${what}\n${await p.eval("document.body.innerText.slice(0, 900)")}`); };
const press = async (what: string) => { await shown(what); await p.click((await p.rect(what))!); };
/** Looks into a tab of the board's browser from outside. */
const look = async (js: string, target = tab) => (await t.call("Runtime.evaluate", { expression: js, returnByValue: true }, target)).result?.value;
const becomes = (what: string, js: string, value: unknown) => until(async () => (await look(js).catch(() => null)) === value, 10_000, `${what} to be ${value}`);
/** Clicks a part of the user's page, where it stands in the picture. */
async function click(sel: string) {
  const r = JSON.parse(await look(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`));
  const c = await p.eval(`(() => { const c = document.querySelector(".wv-sheet canvas"), r = c.getBoundingClientRect(); return { x: r.x, y: r.y, k: r.width / Number(c.dataset.width) }; })()`);
  await p.click({ x: c.x + r.x * c.k, y: c.y + r.y * c.k, w: 0, h: 0 });
}
const openPage = async (name: string) => { await press(outputs); await press(`[...document.querySelectorAll(".wv-pages .link-row")].find((r) => r.textContent.includes(${JSON.stringify(name)}))?.querySelector("button")`); };
const comment = async (sel: string, note: string) => {
  await click(sel);
  await shown(`document.querySelector(".mc-note")`);
  await p.type(note);
  // The picture that belongs to the pick comes right after it.
  await Bun.sleep(500);
  await press(button("Add comment"));
  await shown(`!document.querySelector(".mc-note")`);
};
const commenting = async () => { await press(button("Comment")); await shown(button("Commenting")); await Bun.sleep(700); };
/** Every file of the board's data folder that has these words; its browsers' own profiles are left out. */
function filesWith(words: string): string[] {
  const all = readdirSync(t.d.home, { recursive: true }) as string[];
  return all.filter((f) => !f.startsWith("browsers/") && statSync(join(t.d.home, f), { throwIfNoEntry: false })?.isFile() && readFileSync(join(t.d.home, f)).includes(words));
}

describe.skipIf(!CHROME)("the browser window on a ticket, in a real Chrome", () => {
  beforeAll(async () => {
    t = await startTrial();
    profile = mkdtempSync(join(tmpdir(), "ck-web-user-"));
    user = await launchChrome(CHROME!, profile);
    p = await Page.open(user);
    await p.size(1280, 800, false);
  }, 180_000);

  afterAll(async () => {
    p?.close();
    user?.proc.kill();
    await t?.stop();
    if (user) await user.proc.exited;
    if (profile) rmSync(profile, { recursive: true, force: true });
  });

  test("the user's page is a tab of its own, not the agent's", async () => {
    const agent = await t.work("/cart");
    const seen = () => look(`JSON.stringify([location.pathname, scrollY, document.activeElement.tagName, [...document.querySelectorAll(".it button")].map((b) => b.textContent).join("")])`, agent);
    await until(async () => (await seen())?.includes("/cart"), 10_000, "the agent's page");
    const before = await seen();
    await p.goto(t.ticket);
    await shown(`document.body.innerText.includes("Look at the cart in the browser.")`);
    await shown(outputs);
    await Bun.sleep(1_500);
    // Nothing of the user's browser opens by itself (the small live picture of the agent's tab is LiveTabCard's).
    expect(await p.eval<number>(`document.querySelectorAll("[class*=wv-], canvas").length`)).toBe(0);

    await openPage("Your cart");
    await shown(drawn);
    tab = await until(async () => ((await t.call("Target.getTargets", { filter: [{}] })).targetInfos as any[]).find((x) => x.type === "other" && x.attached)?.targetId, 5_000, "the user's tab");
    expect(tab).not.toBe(agent);
    await click(".it button");
    await becomes("the first cake", `document.querySelector(".it button").textContent`, "2");
    // A turn of the wheel arrives, and the picture follows.
    const at = (await p.rect(`document.querySelector(".wv-sheet canvas")`))!;
    await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: 200 });
    await until(async () => (await look("scrollY")) > 100, 5_000, "the page to scroll");
    await look("scrollTo(0, 0)");
    await Bun.sleep(400);
    expect(await seen()).toBe(before);
    await t.rest();
  });

  test("click, type, go back, and a question of the page", async () => {
    await click("#checkout");
    await becomes("the page", "location.pathname", "/checkout");
    await until(async () => await look(`!!document.querySelector("#order")`), 5_000, "the form");
    await Bun.sleep(500);
    await click("#name");
    await becomes("the cursor", "document.activeElement.id", "name");
    await p.type("Ann Müller");
    await becomes("the name", `document.querySelector("#name").value`, "Ann Müller");
    await click("#order");
    await shown(`document.querySelector(".wv-ask")?.textContent.includes("Place the order for $97?")`);
    await press(`document.querySelector(".wv-ask .btn.primary")`);
    await becomes("the answer", "document.title", "Ordered");
    await press(button("Back"));
    await becomes("the page before", "location.pathname", "/cart");
    await Bun.sleep(600);
  });

  test("comments on two pages, still there after a reload, go as one message without the address's secret", async () => {
    await commenting();
    // The page keeps its width beside the list, so nothing in it moves.
    const wide = await look("innerWidth");
    await comment("h1", "Make this title bigger.");
    await comment("#checkout", "Say Pay now here.");
    expect(await look("innerWidth")).toBe(wide);
    await press(button("Commenting"));
    await Bun.sleep(600);
    await click("#checkout");
    await becomes("the page", "location.pathname", "/checkout");
    await Bun.sleep(700);
    await commenting();
    await comment("#order", "Ask for the phone number too.");
    expect(await p.eval<string>(`document.querySelector(".wv-address input").value`)).toContain(SECRET);

    // A reload within moments of adding cuts off the browser saving that page's picture; the comment then goes without it.
    await until(() => p.eval<boolean>(`new Promise((yes) => { const r = indexedDB.open("ckanban-web-pictures"); r.onsuccess = () => { const c = r.result.transaction("pictures").objectStore("pictures").getAllKeys(); c.onsuccess = () => { r.result.close(); yes(c.result.length === 2); }; }; })`), 5_000, "both pages' pictures to be saved");
    await p.send("Page.reload");
    await shown(outputs);
    await press(outputs);
    await shown(`document.querySelector(".wv-pages")?.textContent.includes("2 comments not sent") && document.querySelector(".wv-pages").textContent.includes("1 comment not sent")`);
    expect(await p.eval<string>("JSON.stringify(localStorage)")).not.toContain(SECRET);
    await openPage("/cart");
    await shown(drawn);
    await press(`document.querySelector(".wv .mc-open")`);
    await shown(`document.querySelector(".mc-note")`);
    await p.eval(`document.querySelector(".mc-note").select()`);
    await p.type("Make this title much bigger.");
    await press(button("Save"));
    await press(button("Send 3 comments"));
    await shown(`!document.querySelector(".wv")`);

    const saved = await until(async () => filesWith("My comments on 2 web pages")[0], 10_000, "the message in the chat");
    const text = readFileSync(join(t.d.home, saved), "utf8");
    for (const words of ["(3 comments)", "Make this title much bigger.", "Say Pay now here.", "Ask for the phone number too."]) expect(text).toContain(words);
    expect(text).not.toContain("Make this title bigger.");
    expect(text.match(/!\[image\]\(/g)!.length).toBeGreaterThanOrEqual(2);
    expect(filesWith(SECRET)).toEqual([]);
    expect(t.d.log()).not.toContain(SECRET);
    await t.rest();
  });

  test("an address that isn't a web page is refused; a page that doesn't answer offers to ask the agent", async () => {
    await openPage("/terms");
    await shown(drawn);
    await press(`document.querySelector(".wv-address input")`);
    await p.eval(`document.querySelector(".wv-address input").select()`);
    await p.type("file:///etc/passwd");
    await p.eval(`document.querySelector(".wv-address").requestSubmit()`);
    await shown(`document.querySelector(".wv-line.err:not([hidden])")`);
    expect(await p.eval<boolean>(`!!${drawn}`)).toBe(true);

    t.shop.close();
    await press(button("Reload"));
    await press(button("Ask @pip to start it"));
    await shown(`!document.querySelector(".wv")`);
    await until(async () => filesWith("Please start the page at")[0], 10_000, "the question in the chat");
    t.shop.open();
    await t.rest();
  });

  test("a lost connection comes back by itself, on the same page", async () => {
    await openPage("/cart");
    await shown(drawn);
    await shown(button("Comment"));
    t.cut();
    await shown(`document.querySelector(".wv-line:not([hidden])")?.textContent.includes("Connecting again")`);
    await shown(`document.querySelector(".wv-line").hidden && ${button("Comment")}`);
    expect(await p.eval<string>(`document.querySelector(".wv-address input").value`)).toEndWith("/cart");
    await press(button("Close the browser"));
    await shown(`!document.querySelector(".wv")`);
    expect(p.takeErrors()).toEqual([]);
  });

  test("the window's calls are the user's only", async () => {
    const at = `/api/profiles/${SLUG}/tickets/${t.id}/web-pages`;
    expect((await t.d.api("GET", at)).status).toBe(403);
  });
});
