// The Chat page's ticket names (`names`): "Cake menu (t_…)" shows as a link on the title, without the id. Every other
// screen shows ids as before.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { TicketHit } from "../../lib/ticketLinkContext";

GlobalRegistrator.register({ url: "https://board.example/#/bakery" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("./Transcript");
const { TicketLinkContext, ticketFinder } = await import("../../lib/ticketLinkContext");

let unmount = () => {};
afterEach(() => { unmount(); document.body.innerHTML = ""; });

const CAKE = "t_20261220_menu", ROSE = "t_20261221_rose", CODE = "t_20261222_code", GONE = "t_20261223_gone";
const hits: Record<string, TicketHit> = {
  [CAKE]: { board: "bakery", boardName: "Bakery", title: "Cake menu" },
  [ROSE]: { board: "flowers", boardName: "Flower shop", title: "Rose boxes" },
  [CODE]: { board: "bakery", boardName: "Bakery", title: "Fix the `cart` page" },
};
const opened: string[] = [];
async function render(text: string, names = true) {
  opened.length = 0;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const find = ticketFinder(async (ids) => Object.fromEntries(ids.filter((i) => hits[i]).map((i) => [i, hits[i]])));
  const links = { ...find, board: "bakery", names, open: (id: string, board: string) => { opened.push(`${board}/${id}`); } };
  await act(async () => root.render(createElement(TicketLinkContext.Provider, { value: links }, createElement(Markdown, { text, drafts: true }))));
  unmount = () => act(() => root.unmount());
  return host;
}
const links = (h: Element) => [...h.querySelectorAll<HTMLAnchorElement>("a.tk-link")];
const words = (h: Element) => links(h).map((a) => a.textContent);

/** What is written, what shows, and the links in it. */
const cases: [string, string, string, string[]][] = [
  ["the title", `I started Cake menu (${CAKE}) for you.`, "I started Cake menu for you.", ["Cake menu"]],
  ["another case", `The cake menu (${CAKE}).`, "The cake menu.", ["cake menu"]],
  ["quotes", `“Cake menu” (${CAKE}) is done`, "“Cake menu” is done", ["Cake menu"]],
  ["other words", `The cake one (${CAKE}) waits.`, "The cake one (Cake menu) waits.", ["Cake menu"]],
  ["no words", `(${CAKE}) waits`, "(Cake menu) waits", ["Cake menu"]],
  ["the end of a longer word", `Pancake menu (${CAKE})`, "Pancake menu (Cake menu)", ["Cake menu"]],
  ["two in one line", `Cake menu (${CAKE}) and Rose boxes (${ROSE}) wait.`, "Cake menu and Rose boxes wait.", ["Cake menu", "Rose boxes"]],
  ["an unknown id", `Old sign (${GONE}) and Cake menu (${CAKE})`, "Old sign and Cake menu", ["Cake menu"]],
  ["an unknown id at the end", `like Thank-you cards (${GONE}).`, "like Thank-you cards.", []],
  ["an unknown id after bold", `**Old sign** (${GONE}) waits`, "Old sign waits", []],
  ["an unknown id first", `(${GONE}) waits`, "waits", []],
  ["an unknown id without brackets", `Old sign ${GONE} waits`, `Old sign ${GONE} waits`, []],
  ["a title with code in it", `Fix the \`cart\` page (${CODE}) is next`, "Fix the cart page is next", ["Fix the cart page"]],
  ["a title on the line above", `Cake menu\n(${CAKE})`, "Cake menu(Cake menu)", ["Cake menu"]],
];
for (const [name, text, shows, linked] of cases) {
  test(`names: ${name}`, async () => {
    const h = await render(text);
    expect(h.textContent!.trim()).toBe(shows);
    expect(words(h)).toEqual(linked);
    expect(h.querySelector(".tk-meta")).toBeNull();
  });
}

test("a bold title is the link, and stays bold", async () => {
  const h = await render(`- **Cake menu** (${CAKE}): ready\n- **New: Rose boxes** (${ROSE})`);
  expect([...h.querySelectorAll("li")].map((l) => l.textContent)).toEqual(["Cake menu: ready", "New: Rose boxes"]);
  expect([...h.querySelectorAll("strong a.tk-link")].map((a) => a.textContent)).toEqual(["Cake menu", "Rose boxes"]);
  unmount();
  expect(words(await render(`**Cake menu (${CAKE})** is ready`))).toEqual(["Cake menu"]);
  // Bold that starts inside the title: the link holds both parts. Cut through a bold piece, the brackets hold it.
  unmount();
  const part = await render(`Cake **menu** (${CAKE})`);
  expect(words(part)).toEqual(["Cake menu"]);
  expect([...part.querySelectorAll("strong")].map((s) => s.textContent)).toEqual(["menu"]);
  unmount();
  expect((await render(`**New: Cake** menu (${CAKE})`)).textContent!.trim()).toBe("New: Cake menu (Cake menu)");
});

test("a click opens the ticket on the board the lookup gave, Cmd-click stays the browser's", async () => {
  const h = await render(`Rose boxes (${ROSE})`);
  const [a] = links(h);
  expect([a.getAttribute("href"), a.title]).toEqual([`#/flowers/${ROSE}`, "Open “Rose boxes” on Flower shop"]);
  const click = (o: MouseEventInit) => { const e = new MouseEvent("click", { bubbles: true, cancelable: true, ...o }); act(() => { a.dispatchEvent(e); }); return e.defaultPrevented; };
  expect([click({ metaKey: true }), opened.length]).toEqual([false, 0]);
  expect([click({}), opened]).toEqual([true, [`flowers/${ROSE}`]]);
});

test("one id on two boards: the link says which one it opens when the words name the other", async () => {
  const h = await render(`Bread list (${ROSE})`);
  expect(h.textContent!.trim()).toBe("Bread list (Rose boxes)");
  links(h)[0].click();
  expect(opened).toEqual([`flowers/${ROSE}`]);
});

test("a code block keeps the id, and a bare id looks as on every other screen", async () => {
  const h = await render(`${CAKE} waits\n\n\`\`\`\nCake menu (${CAKE})\n\`\`\``);
  expect(h.textContent!.trim()).toStartWith(`${CAKE} (Cake menu) waits`);
  expect(h.querySelector("pre")!.textContent).toContain(`Cake menu (${CAKE})`);
});

test("an id not found yet shows no code, and its title is the link once the board answers", async () => {
  let answer!: (found: Record<string, TicketHit>) => void;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const value = { ...ticketFinder(() => new Promise((r) => { answer = r; })), board: "bakery", names: true, open: () => {} };
  await act(async () => root.render(createElement(TicketLinkContext.Provider, { value }, createElement(Markdown, { text: `like Cake menu (${CAKE}).`, drafts: true }))));
  unmount = () => act(() => root.unmount());
  expect(host.textContent!.trim()).toBe("like Cake menu.");
  await act(async () => answer({ [CAKE]: hits[CAKE] }));
  expect([host.textContent!.trim(), words(host)]).toEqual(["like Cake menu.", ["Cake menu"]]);
});

test("an unknown id in a code block or inline code stays", async () => {
  const h = await render(`run \`open (${GONE})\`\n\n\`\`\`\nOld sign (${GONE})\n\`\`\``);
  expect(h.querySelector("pre")!.textContent).toContain(`Old sign (${GONE})`);
  expect(h.querySelector("code:not(pre code)")!.textContent).toBe(`open (${GONE})`);
});

test("every other screen shows ids as before", async () => {
  const h = await render(`**Cake menu** (${CAKE}), the rose one (${ROSE}), (${GONE})`, false);
  expect(h.innerHTML).toContain(`<strong>Cake menu</strong> (<a class="tk-id tk-link" href="#/bakery/${CAKE}"`);
  expect(words(h)).toEqual([CAKE, ROSE]);
  expect(h.textContent!.trim()).toBe(`Cake menu (${CAKE} (Cake menu)), the rose one (${ROSE} Flower shop (Rose boxes)), (${GONE})`);
});
