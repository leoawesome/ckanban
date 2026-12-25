// "Try this" and the run card: addresses and files that exist open with a tap; everything else stays the words as typed.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { FileLinks } from "../../lib/fileLinkContext";
import type { OutputFile, RunUndo } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
globalThis.EventSource = class { addEventListener() {} close() {} } as unknown as typeof EventSource;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FileLinkContext } = await import("../../lib/fileLinkContext");
const { TryItCard } = await import("./TryItCard");
const { RunUndoCard } = await import("./RunUndoCard");

let unmount = () => {};
afterEach(() => { unmount(); document.body.innerHTML = ""; });
const opened: string[] = [];
const OUT = "/data/t1/outputs";
/** What the board says exists: the ticket's folder has index.html and src/app.ts, Outputs has the rest. */
const there = new Set(["index.html", "src/app.ts", "README.md", `${OUT}/cost.md`, `${OUT}/weekly/plan.md`, `${OUT}/a/twice.md`, `${OUT}/b/twice.md`, `${OUT}/script.js`, "test/x.test.ts"]);
const links: FileLinks = { find: async (paths) => new Set(paths.filter((p) => there.has(p))), open: (p) => void opened.push(p) };
const out = ["cost.md", "weekly/plan.md", "a/twice.md", "b/twice.md", "script.js"].map((name): OutputFile => ({ name, size: 1, updatedAt: "2026-01-01T00:00:00Z" }));
async function draw(el: ReturnType<typeof createElement>) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(FileLinkContext.Provider, { value: links }, el)));
  unmount = () => act(() => root.unmount());
}
const tried = (text: string, changed?: RunUndo["files"]) => draw(createElement(TryItCard, { item: { at: "2026-01-01T00:00:00Z", text }, outputs: out, outputDir: OUT, changed }));
const box = () => document.querySelector(".try-it-text")!;
const anchors = () => [...box().querySelectorAll("a")];
const paths = () => anchors().map((a) => (a as HTMLElement).dataset.path);

test("a web address becomes a link in a new tab, without the sentence's own colon", async () => {
  await tried("Open http://127.0.0.1:3217: the page loads. Then https://example.com/a?b=1&c=2.");
  expect(anchors().map((a) => a.getAttribute("href"))).toEqual(["http://127.0.0.1:3217", "https://example.com/a?b=1&c=2"]);
  expect(anchors()[0].getAttribute("target")).toBe("_blank");
  expect(anchors()[0].getAttribute("rel")).toContain("noopener");
  expect(box().textContent!.trim()).toBe("Open http://127.0.0.1:3217: the page loads. Then https://example.com/a?b=1&c=2.");
});

test("a bare name opens the one file in Outputs that has it, by its full place", async () => {
  await tried("Open cost.md in the outputs, then `plan.md`.");
  expect(paths()).toEqual([`${OUT}/cost.md`, `${OUT}/weekly/plan.md`]);
  await act(async () => anchors()[0].click());
  expect(opened.at(-1)).toBe(`${OUT}/cost.md`);
});

test("a bare name two files share, one nobody has, and one that is only in the project stay text", async () => {
  await tried("Open twice.md, gone.md, `README.md` and e.g. version 2.0.");
  expect(anchors()).toHaveLength(0);
});

test("a file this run changed opens by its bare name; a deleted one, or one Outputs has too, doesn't", async () => {
  await tried("Open index.html, old.html and cost.md", [
    { path: "index.html", change: "changed" }, { path: "old.html", change: "deleted" }, { path: "docs/cost.md", change: "added" },
  ]);
  expect(paths()).toEqual(["index.html"]);
});

test("a path with a folder opens when it exists", async () => {
  await tried("Look at src/app.ts and src/gone.ts");
  expect(paths()).toEqual(["src/app.ts"]);
});

test("commands stay as typed, with their addresses and files", async () => {
  const text = "Run curl -fsSL https://example.com/install | bash, or bun test test/x.test.ts, or `cat cost.md`";
  await tried(text);
  expect(anchors()).toHaveLength(0);
  expect(box().textContent!.replace(/`/g, "").trim()).toBe(text.replace(/`/g, ""));
  unmount();
  document.body.innerHTML = "";
  await tried("Run bun test. Then open cost.md");
  expect(paths()).toEqual([`${OUT}/cost.md`]);
});

// Script addresses ("[go](javascript:…)") are DOMPurify's job, as in every message; it doesn't work right in happy-dom, so
// that part is checked in a real browser.
test("an AI's words never become live HTML or a picture that loads from outside", async () => {
  await tried('<img src=x onerror=alert(1)> <script>alert(1)</script> <a href="javascript:alert(1)">tap</a> ![p](https://evil.example/p.png) The <time> stays');
  expect(box().querySelector("script, img, iframe, [onerror]")).toBeNull();
  expect(anchors().map((a) => a.getAttribute("href"))).toEqual(["https://evil.example/p.png"]);
  expect(box().textContent).toContain("<img src=x onerror=alert(1)>");
  expect(box().textContent).toContain("The <time> stays");
});

test("a path outside the ticket's folders, or up and out of them, stays text", async () => {
  await tried("Open /etc/passwd.txt, ../../secret/key.md and ~/.ssh/config.txt");
  expect(anchors()).toHaveLength(0);
});

test("many files keep their sentence: they don't fold into one button", async () => {
  await tried("Compare cost.md, plan.md, script.js and src/app.ts now");
  expect(paths()).toHaveLength(4);
  expect(box().querySelector(".path-fold")).toBeNull();
});

test("the warning for a run that named nothing has no links", async () => {
  await tried("");
  expect(document.querySelector(".try-it.warn")?.textContent).toContain("Nothing to try");
  expect(anchors()).toHaveLength(0);
});

test("the run card's files open when they exist, by their exact path; a deleted one is text", async () => {
  await draw(createElement(RunUndoCard, { slug: "s", ticketId: "t1", onChange() {}, run: {
    id: "r", run: 1, startedAt: "", endedAt: "", durationMs: 1, overlapped: false, state: "ready", count: 4,
    files: [{ path: "index.html", change: "changed" }, { path: "src/app.ts", change: "deleted" }, { path: "*x*.md", change: "added" }, { path: "README.md", change: "changed" }],
  } }));
  const a = [...document.querySelectorAll<HTMLElement>(".run-card-path .path-chip")];
  expect(a.map((x) => x.textContent)).toEqual(["index.html", "README.md"]);
  expect(document.querySelector(".run-card-files")?.textContent).toContain("*x*.md");
  await act(async () => a[0].click());
  expect(opened.at(-1)).toBe("index.html");
});

test("a task's work in its main ticket's chat: the task's title, only the files under it, and Undo", async () => {
  await draw(createElement(RunUndoCard, { slug: "s", ticketId: "t1", onChange() {}, run: {
    id: "h", run: 0, task: { id: "t_2", title: "New prices" }, startedAt: "", endedAt: "", durationMs: 90_000, overlapped: true, state: "ready", count: 1,
    files: [{ path: "index.html", change: "changed" }],
  } }));
  expect(document.querySelector(".run-card-title")!.textContent).toBe("New prices");
  expect(document.querySelector(".run-card-meta")!.textContent).toBe("1 file changed");
  expect(document.querySelector(".run-card-note")!.textContent).toContain("only this task's files");
  const button = document.querySelector<HTMLButtonElement>(".run-card-btn")!;
  expect(button.textContent).toBe("Undo");
  await act(async () => button.click());
  expect(document.body.textContent).toContain("Undo this task's work?");
  expect(document.body.textContent).toContain("Undo work");
  expect(document.body.textContent).not.toMatch(/this run|Run finished/);
});
