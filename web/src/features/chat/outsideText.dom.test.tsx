// Text written by alerts and Small jobs (Markdown `guarded`): nothing in it may load from another address by itself.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
globalThis.EventSource = class { addEventListener() {} close() {} } as unknown as typeof EventSource;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("./Transcript");
const { keepInside } = await import("./outsideText");
const { diagramBlocks } = await import("./diagrams");
const { HelpCardView } = await import("../../app/HelpMenu");

const own = `/api/attachments/${"a".repeat(32)}.png`;
let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
  document.body.innerHTML = "";
});

function render(el: unknown) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(el as never));
  unmount = () => act(() => root.unmount());
  return host;
}
const guarded = (text: string) => render(createElement(Markdown, { text, guarded: true }));
/** Every address in an attribute the browser fetches by itself. */
const fetched = (host: HTMLElement) => [...host.querySelectorAll("*")].flatMap((el) => [...el.attributes]
  .filter((a) => a.name !== "href" || el.tagName !== "A").filter((a) => a.name !== "title" && /evil|url\(/i.test(a.value)).map((a) => `${el.tagName} ${a.name}`));

test("a picture from another address becomes a plain link", () => {
  const host = guarded("Look: ![the plan](https://evil.example/p.png?x=secret) done");
  expect(host.querySelector("img")).toBeNull();
  const a = host.querySelector("a")!;
  expect(a.getAttribute("href")).toBe("https://evil.example/p.png?x=secret");
  expect(a.textContent).toBe("the plan (evil.example)");
  expect(a.getAttribute("rel")).toContain("noreferrer");
});

test("nothing else in the text loads from another address either", () => {
  const e = "https://evil.example/x";
  for (const html of [
    `<img src="//evil.example/x">`, `<img src="/\\evil.example/x">`, `<img src="${own}" srcset="${e} 2x">`,
    `<picture><source srcset="${e}"><img src="${own}"></picture>`, `<video src="${e}" poster="${e}"></video>`,
    `<video poster="${e}"><source src="${e}"><track src="${e}"></video>`, `<audio src="${e}"></audio>`,
    `<table background="${e}"><tr><td background="${e}">a</td></tr></table>`, `<p style="background:url(${e})">a</p>`,
    `<svg><image href="${e}"/><use href="${e}#a"/><rect fill="url(${e}#a)" filter="url(${e}#a)"/></svg>`,
    `<svg><style>@import "${e}";</style><filter><feImage href="${e}"/></filter></svg>`, `<style>@import "${e}";</style>`,
    `<link rel="stylesheet" href="${e}">`, `<math><mtext><img src="${e}"></mtext></math>`,
  ]) {
    // Straight on a page's document: the test page's DOM loses parts of some of these in DOMPurify.
    const doc = document.implementation.createHTMLDocument("");
    doc.body.innerHTML = `<p>bye</p>${html}`;
    keepInside(doc);
    expect({ html, fetched: fetched(doc.body) }).toEqual({ html, fetched: [] });
    expect(doc.body.textContent).toContain("bye");
  }
});

test("a foreign picture inside a link leaves one link, with its words", () => {
  const host = guarded("[![shot](https://evil.example/a.png)](https://example.com/page)");
  expect(host.querySelectorAll("a").length).toBe(1);
  expect(host.querySelector("a")!.getAttribute("href")).toBe("https://example.com/page");
  expect(host.textContent).toContain("shot (evil.example)");
});

test("the board's own pictures still show", () => {
  expect(guarded(`![a](${own}) ![b](http://localhost:4000${own})`).querySelectorAll("img").length).toBe(2);
});

test("a diagram that could load something stays as its source", () => {
  const drawn = (t: string) => {
    const doc = document.implementation.createHTMLDocument("");
    doc.body.innerHTML = "<pre><code class='language-mermaid'></code></pre>";
    doc.querySelector("code")!.textContent = t;
    diagramBlocks(doc, false, true);
    return !!doc.querySelector(".diagram");
  };
  expect(drawn("flowchart LR\n  A[Save] --> B[Send]")).toBe(true);
  for (const t of ['flowchart LR\n  A@{ img: "https://evil.example/x" }', "flowchart LR\n  A --> B\n  style A fill:url(//evil.example)",
    '%%{init: {"themeCSS": "x"}}%%\nflowchart LR\n  A --> B', "flowchart LR\n  A[#104;ttps]", "---\nconfig:\n  theme: base\n---\nflowchart LR\n  A --> B"]) {
    expect({ t, drawn: drawn(t) }).toEqual({ t, drawn: false });
  }
});

test("an ordinary chat message keeps its pictures", () => {
  const host = render(createElement(Markdown, { text: "![a](https://example.com/a.png)" }));
  expect(host.querySelector("img")!.getAttribute("src")).toBe("https://example.com/a.png");
});

test("an explanation is shown guarded", () => {
  const card = { id: "1", kind: "recap", text: "![x](https://evil.example/a.png)", at: "2026-12-22T10:00:00.000Z", costUsd: 0 };
  const host = render(createElement(HelpCardView, { card: card as never }));
  expect(host.querySelector("img")).toBeNull();
  expect(host.querySelector("a")!.textContent).toBe("x (evil.example)");
});
