import { expect, test } from "bun:test";
import { MAX_SENT, anchorLine, buildTree, isOpen, isReviewComments, reviewKey, reviewMessage, shownState, treeOrder, withSent, type ReviewComment } from "./review";

test("reviewMessage lists every comment with path:line, the quoted code and the text", () => {
  const msg = reviewMessage([
    { id: "2", path: "web/src/api.ts", line: 9, code: "  return x;", text: "Return a copy.\nAnd log it." },
    { id: "1", path: "src/server/usage.ts", line: 43, code: "t.days = groupByDay(rows);", text: "Group by local day." },
  ]);
  expect(msg).toBe([
    "Review comments on your changes (2 comments). Please address each one:",
    "",
    "1. [1] `src/server/usage.ts:43`",
    "   > t.days = groupByDay(rows);",
    "   Group by local day.",
    "",
    "2. [2] `web/src/api.ts:9`",
    "   > return x;",
    "   Return a copy.",
    "   And log it.",
    "",
    "When you have handled them, call the `answer_review` tool once with every comment's id (the [c_…] tag), fixed true or false, and a one-line note on what you changed or why it is still open.",
  ].join("\n"));
  expect(reviewMessage([{ id: "1", path: "a", line: 1, code: "", text: "x" }])).toContain("(1 comment)");
});

test("buildTree groups by folder, folders first, and merges single-folder chains", () => {
  const files = ["src/server/usage.ts", "src/server/csv.ts", "web/src/api.ts", "README.md", "test/csv.test.ts"].map((path) => ({ path }));
  const tree = buildTree(files);
  expect(tree.dirs.map((d) => d.name)).toEqual(["src/server", "test", "web/src"]);
  expect(tree.dirs[0].files.map((f) => f.path)).toEqual(["src/server/csv.ts", "src/server/usage.ts"]);
  expect(tree.dirs[0].path).toBe("src/server");
  expect(tree.files.map((f) => f.path)).toEqual(["README.md"]);
  expect(treeOrder(tree).map((f) => f.path)).toEqual([
    "src/server/csv.ts", "src/server/usage.ts", "test/csv.test.ts", "web/src/api.ts", "README.md",
  ]);
});

test("buildTree keeps a folder that has files and subfolders", () => {
  const tree = buildTree([{ path: "a/x.ts" }, { path: "a/b/y.ts" }]);
  expect(tree.dirs[0]).toMatchObject({ name: "a", files: [{ path: "a/x.ts" }] });
  expect(tree.dirs[0].dirs[0]).toMatchObject({ name: "b", path: "a/b" });
});

test("review comments storage", () => {
  expect(reviewKey("kanban", "t_1")).toBe("ckanban.review.kanban.t_1");
  expect(isReviewComments([{ id: "1", path: "a", line: 1, code: "", text: "x" }])).toBe(true);
  expect(isReviewComments([{ path: "a" }])).toBe(false);
  expect(isReviewComments("nope")).toBe(false);
});

const c = (over: Partial<ReviewComment> = {}): ReviewComment => ({ id: "c_1", path: "a.ts", line: 5, code: "x()", text: "Rename", ...over });

test("open comments sent again say so and carry Claude's last note", () => {
  const msg = reviewMessage([c({ state: "open", note: "Not sure what name" })], true);
  expect(msg.startsWith("These review comments are still open (1 comment)")).toBe(true);
  expect(msg).toContain("(Your last note: Not sure what name)");
});

test("a sent comment waits while the ticket works and counts as open once the run is over", () => {
  expect(shownState(c({ state: "sent" }), true)).toBe("waiting");
  expect(shownState(c({ state: "sent" }), false)).toBe("unanswered");
  expect(shownState(c({ state: "fixed" }), false)).toBe("fixed");
  expect(isOpen(c({ state: "open" }), true)).toBe(true);
  expect(isOpen(c({ state: "sent" }), true)).toBe(false);
  expect(isOpen(c({ state: "sent" }), false)).toBe(true);
  expect(isOpen(c({ state: "fixed" }), false)).toBe(false);
});

test("withSent marks new comments sent and drops the oldest fixed ones past the cap", () => {
  const old = Array.from({ length: MAX_SENT }, (_, i) => c({ id: `o${i}`, state: i === 3 ? "fixed" : "open" }));
  const next = withSent(old, [c({ id: "n1", note: "stale" })]);
  expect(next.length).toBe(MAX_SENT);
  expect(next.some((x) => x.id === "o3")).toBe(false);
  expect(next.at(-1)).toEqual({ id: "n1", path: "a.ts", line: 5, code: "x()", text: "Rename", state: "sent" });
  expect(withSent(Array.from({ length: MAX_SENT }, (_, i) => c({ id: `o${i}`, state: "open" })), [c({ id: "n" })])[0].id).toBe("o1");
});

test("anchorLine follows the commented code when Claude moves lines", () => {
  const lines = [{ new: 4, text: "a()" }, { new: null, text: "x()" }, { new: 7, text: "x()" }, { new: 20, text: "  x()" }];
  expect(anchorLine({ line: 5, code: "x()" }, lines)).toBe(7);
  expect(anchorLine({ line: 18, code: "x()" }, lines)).toBe(20);
  expect(anchorLine({ line: 5, code: "gone()" }, lines)).toBe(null);
  expect(anchorLine({ line: 4, code: "" }, lines)).toBe(4);
  expect(anchorLine({ line: 9, code: " " }, lines)).toBe(null);
});
