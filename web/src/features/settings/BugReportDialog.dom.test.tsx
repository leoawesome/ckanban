// Report a bug: typed words are never dropped without a question, and a failed send is seen. Nothing here reaches GitHub.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const realFetch = globalThis.fetch;
const realScroll = Element.prototype.scrollIntoView;
afterAll(async () => {
  globalThis.fetch = realFetch;
  Element.prototype.scrollIntoView = realScroll;
  await GlobalRegistrator.unregister();
});

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BugReportDialog } = await import("./BugReportDialog");

let root: ReturnType<typeof createRoot>;
let closed = 0;
let sent: PromiseWithResolvers<Response>[] = [];
let views: { text: string; how: unknown }[] = [];
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
const click = (label: string) => act(async () => { button(label).click(); });
const answer = (body: object, status = 200) => act(async () => { sent.at(-1)!.resolve(Response.json(body, { status })); });
const asked = () => document.body.textContent!.includes("Discard draft?");
const failure = { url: null, fallbackUrl: "https://github.com/x/y/issues/new", error: "GitHub is away", screenshots: [] };

beforeEach(async () => {
  closed = 0;
  sent = [];
  views = [];
  Element.prototype.scrollIntoView = function (how) { views.push({ text: this.textContent!, how }); };
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).endsWith("/draft")) return Response.json({ blocks: [{ id: "env", label: "Version and system", text: "v1" }], screenshots: [] });
    if (!String(url).endsWith("/api/bug-report")) return Response.json({});
    sent.push(Promise.withResolvers<Response>());
    return sent.at(-1)!.promise;
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root.render(createElement(BugReportDialog, { onClose: () => { closed++; } })); });
  const title = document.querySelector<HTMLInputElement>("input[maxlength]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "The oven is cold");
    title.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Report bug");
  expect(sent.length).toBe(1);
  views = [];
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

test("closing while it sends asks first, and the words are still there after a failure", async () => {
  expect(button("Reporting…").disabled).toBe(true);
  await click("Cancel");
  expect([closed, asked()]).toEqual([0, true]);
  await answer(failure);
  expect(document.querySelector<HTMLInputElement>("input[maxlength]")!.value).toBe("The oven is cold");
  expect(document.body.textContent).toContain("GitHub is away");
});

test("the question goes away once the report is sent: nothing can be lost any more", async () => {
  await click("Cancel");
  expect(asked()).toBe(true);
  await answer({ ...failure, url: "https://github.com/x/y/issues/1", error: null });
  expect(document.body.textContent).toContain("Bug reported");
  expect(asked()).toBe(false);
  await click("Done");
  expect(closed).toBe(1);
});

test("a failed send comes into view, each time and for both kinds of failure", async () => {
  await answer(failure);
  expect(views.map((v) => [v.text.includes("GitHub is away"), v.text.includes("Open on GitHub instead"), v.how])).toEqual([[true, true, { block: "nearest" }]]);
  await click("Report bug");
  await answer({ error: "The board is away" }, 500);
  expect(views.length).toBe(2);
  expect(views[1].text).toContain("The board is away");
});
