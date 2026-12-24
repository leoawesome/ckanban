// Long addresses in chat text (Markdown): the site and the last part show, the rest stays in the text unseen, so copied
// words keep the whole address. An address of a ticket on this board looks and opens like its bare id.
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
afterEach(() => { unmount(); document.body.innerHTML = ""; history.replaceState(null, "", "#/bakery"); });

const ID = "t_20261224_cake";
const opened: [string, string][] = [];
const hits: Record<string, TicketHit> = { [ID]: { board: "bakery", boardName: "Bakery", title: "Order a cake" } };
async function render(text: string, props: Partial<Parameters<typeof Markdown>[0]> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const find = ticketFinder(async (ids) => Object.fromEntries(ids.filter((i) => hits[i]).map((i) => [i, hits[i]])));
  const links = { ...find, board: "bakery", open: (id: string, board: string) => { opened.push([id, board]); location.hash = `#/${board}/${id}`; } };
  await act(async () => root.render(createElement(TicketLinkContext.Provider, { value: links }, createElement(Markdown, { text, ...props }))));
  unmount = () => act(() => root.unmount());
  return host;
}
/** What the eye sees of a link: the unseen parts out, "…" where something is left out. */
function seen(a: Element): string {
  return [...a.childNodes].map((n) => {
    const el = n as Element;
    if (n.nodeType !== 1) return n.textContent;
    return el.className === "url-cut" ? "…" : el.className === "path-dir" ? "" : n.textContent;
  }).join("");
}
const link = (host: Element) => host.querySelector("a")!;

const SLACK = "https://cornerbakery.slack.example.com/archives/C0123456789/p1796608272794259";
const cases: [string, string, string][] = [
  ["Slack", SLACK, "cornerbakery.slack.example.com/…/p1796608272794259"],
  ["GitHub keeps two parts more", "https://github.com/cornerbakery/website/pull/1284", "github.com/…/website/pull/1284"],
  ["a query goes", "https://search.example.com/_dashboards/app/discover#/?_g=(time:(from:now-15m))&_a=1", "search.example.com/…/discover…"],
  ["a port stays", "http://192.168.1.20:8080/reports/2026/december/index.html", "192.168.1.20:8080/…/index.html"],
  ["one part only", "https://docs.example.com/a-page-with-a-fairly-long-name", "docs.example.com/a-page-with-a-fairly-long-name"],
  ["a very long last part", `https://docs.example.com/team/${"handbook-".repeat(9)}`, "docs.example.com/…/handbook-handbook-handbook-h…"],
  ["Chinese", "https://zh.wikipedia.org/wiki/分类/很长的页面/三夹板和其他木板的说明文章", "zh.wikipedia.org/…/三夹板和其他木板的说明文章"],
  ["site and query only", `https://shop.example.com/?token=${"a".repeat(40)}`, "shop.example.com/…"],
];
for (const [name, url, short] of cases) {
  test(`short: ${name}`, async () => {
    const a = link(await render(`Look at ${url} please`));
    expect(seen(a)).toBe(short);
    // Copied words, the hover and the tap: the whole address.
    expect(a.textContent).toBe(url);
    expect(a.title).toBe(url);
    expect(new URL(a.href).href).toBe(new URL(url).href);
    expect(a.target).toBe("_blank");
  });
}

test("the site is the one it really opens, not a name in front of an @", async () => {
  const url = "https://good.example@bad.example/account/settings/verify-now";
  const a = link(await render(`[${url}](${url})`));
  expect(new URL(a.href).host).toBe("bad.example");
  expect(seen(a)).toBe("bad.example/…/verify-now");
  expect(a.textContent).toBe(url);
});

test("a site whose letters aren't what the browser opens is never shortened", async () => {
  const url = "https://www.\u0430pple-example.com/account/settings/verify-now"; // a Cyrillic а
  const a = link(await render(`[${url}](${url})`));
  expect(a.querySelector(".url-cut")).toBeNull();
  expect(a.textContent).toBe(url);
});

test("left as they are: short addresses, named links, code, commands, drafts and saved documents", async () => {
  const none = async (text: string, props = {}) => {
    const host = await render(text, props);
    expect(host.querySelector(".url-cut")).toBeNull();
    expect(host.textContent).toContain("example.com");
    unmount();
  };
  await none("https://example.com/menu/cakes");
  await none(`[the thread on example.com](${SLACK})`);
  await none(`[https://slack.example.com/archives/C0123456789/another-place](${SLACK})`);
  await none(`Run \`curl ${SLACK}\` now`);
  await none(`Here:\n\n\`\`\`\n${SLACK}\n\`\`\``);
  await none(`Run curl -fsSL ${SLACK}`);
  await none(`Send this:\n\n> See ${SLACK}`, { drafts: true });
  await none(SLACK, { wholeLinks: true });
});

const own = `https://board.example/#/bakery/${ID}`;
for (const url of [own, `http://127.0.0.1:4117/#/bakery/${ID}`, `http://localhost:4117/#/bakery/${ID}`]) {
  test(`a ticket's address looks and opens like its id: ${url}`, async () => {
    const host = await render(`See ${url} first`);
    const a = link(host);
    expect(a.className).toBe("tk-id tk-link");
    expect(seen(a)).toBe(ID);
    expect(a.textContent).toBe(url);
    expect(a.getAttribute("href")).toBe(`#/bakery/${ID}`);
    expect(a.hasAttribute("target")).toBe(false);
    expect(host.querySelector(".tk-meta")?.textContent).toBe(" (Order a cake)");
    opened.length = 0;
    act(() => a.click());
    expect(opened).toEqual([[ID, "bakery"]]);
  });
}

test("a place inside a ticket (a tab, a file) is kept when its address opens", async () => {
  const a = link(await render(`${own}?tab=outputs&file=report.md`));
  expect(seen(a)).toBe(ID);
  act(() => a.click());
  expect(location.hash).toBe(`#/bakery/${ID}?tab=outputs&file=report.md`);
});

test("only a ticket that is found, at this board's address, and only outside drafts", async () => {
  const plain = async (text: string, props = {}) => {
    const a = link(await render(text, props));
    expect(a.classList.contains("tk-link")).toBe(false);
    expect(a.target).toBe("_blank");
    unmount();
    return a;
  };
  expect(seen(await plain("http://127.0.0.1:4117/#/bakery/t_20261224_gone"))).toBe("127.0.0.1:4117/…/t_20261224_gone");
  await plain(`https://other.example/#/bakery/${ID}`);
  await plain(`[that ticket](${own})`);
  expect((await plain(`Send this:\n\n> ${own}`, { drafts: true })).textContent).toBe(own);
});
