import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
mock.module("../../hooks/usePlanTotals", () => ({ usePlanRate: () => null }));
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");

let root: ReturnType<typeof createRoot>;
function mount(element: React.ReactElement) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(element));
}
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const { TaskResults } = await import("./ResultCardView");
const { FileLinkContext } = await import("../../lib/fileLinkContext");
const result = { ticketId: "a", at: "2026-12-17T01:00:00Z", title: "Check phones", summary: "Fits small phones.",
  kind: "build", author: "codex", report: "/report.md", folderFiles: 2, outcome: "done" };

test("each success shows its result, clear face and role, with details and actions on demand", () => {
  const open = mock(() => {}), task = mock(() => {});
  mount(createElement(FileLinkContext.Provider, { value: { open, find: async () => new Set<string>() } },
    createElement(TaskResults, { results: [{ ...result,
      delivery: { wake: "1 update from a tool ticket", at: result.at, summary: result.summary } },
      { ...result, ticketId: "b", author: null, summary: " ", kind: "test" }], onOpenTicket: task })));
  const rows = document.querySelectorAll<HTMLButtonElement>(".result-head");
  expect(rows.length).toBe(2);
  expect(rows[0].textContent).toContain(result.summary);
  expect(rows[0].querySelector(".dk-face")).toBeTruthy();
  expect(rows[0].querySelector(".mate-badge")).toBeNull();
  expect(rows[0].querySelector(".result-role svg")).toBeTruthy();
  expect(rows[0].querySelector("time")?.dateTime).toBe(result.at);
  expect(rows[1].textContent).toContain("Passed");
  expect(rows[1].textContent).toContain(result.title);
  expect(rows[1].textContent).not.toContain("@");
  act(() => rows[0].click());
  expect(rows[0].getAttribute("aria-expanded")).toBe("true");
  expect(rows[1].getAttribute("aria-expanded")).toBe("false");
  expect(rows[0].textContent).toContain(result.title);
  expect(document.querySelector(".result-body")?.textContent).toContain(result.summary);
  expect(document.querySelector("details summary")?.textContent).toBe("Board update");
  expect(document.querySelector("details")?.textContent).toContain("Update from 1 task");
  expect(document.querySelector(".result-meta")?.textContent).toContain("2 files");
  const actions = document.querySelectorAll<HTMLButtonElement>(".result-acts button");
  expect(actions.length).toBe(2);
  act(() => actions.forEach(b => b.click()));
  expect(open).toHaveBeenCalledWith(result.report);
  expect(task).toHaveBeenCalledWith("a");
});

test("a question and a failed check stay separate and open, older alerts start closed", () => {
  mount(createElement(TaskResults, { results: [result, { ...result, ticketId: "b", outcome: "needs_input" },
    { ...result, ticketId: "c", kind: "test", verdict: "problem" }, { ...result, ticketId: "d", at: "2025", outcome: "blocked" }],
    seenUntil: "2026", onOpenTicket: () => {} }));
  expect(document.querySelector(".ask.open")?.textContent).toContain("Has a question");
  expect(document.querySelector(".bad.open")?.textContent).toContain("Found a problem");
  expect(document.querySelector(".bad:not(.open)")?.textContent).toContain("Blocked");
});

const { BotNames, botNames } = await import("../../hooks/botNames");

test("saved results follow board handles on success, problems and questions without exposing IDs", () => {
  const author = "a".repeat(32);
  const check = { ...result, author, kind: "test" };
  const cards = createElement(TaskResults, { results: [check,
    { ...check, ticketId: "b", verdict: "problem" },
    { ...check, ticketId: "c", outcome: "needs_input" },
    { ...check, ticketId: "d", author: "old" },
    { ...check, ticketId: "e", author: "b".repeat(32) },
    { ...check, ticketId: "f", author: "claude" },
  ], onOpenTicket: () => {} });
  const view = (handle?: string) => createElement(BotNames.Provider, { value: botNames(handle ? {
    default: null, teammates: [{ name: author, handle } as import("../../lib/api/types/teammates").BoardTeammate],
    legacyOwners: [{ name: "old", label: "Former tester", hidden: true }],
  } : null) }, cards);
  mount(view());
  expect(document.querySelector(".result-by b")?.textContent).toBe("@unknown teammate");
  for (const handle of ["codex", "quality-assurance-lead"]) {
    act(() => root.render(view(handle)));
    expect(Array.from(document.querySelectorAll(".result-by b"), b => b.textContent))
      .toEqual([`@${handle}`, "@Former tester", "@unknown teammate", "@claude"]);
    expect(Array.from(document.querySelectorAll(".mate-turn .turn-name b"), b => b.textContent))
      .toEqual([`@${handle}`, `@${handle}`]);
    expect(document.querySelector(".passed")?.textContent).toBe("Passed");
    expect(document.body.textContent).not.toContain(author);
  }
});
