import { expect, test } from "bun:test";
import { fileFinder } from "../../lib/fileLinkContext";
import { codePath, splitFileName, splitPathLabel, textPaths } from "./filePaths";

test("codePath takes relative, absolute and home paths", () => {
  expect(codePath("applications/sierra/swe-agent/review-for-leo.md")).toBe("applications/sierra/swe-agent/review-for-leo.md");
  expect(codePath("/Users/leo/notes/a.txt")).toBe("/Users/leo/notes/a.txt");
  expect(codePath("~/docs/plan.md")).toBe("~/docs/plan.md");
  expect(codePath("./README.md")).toBe("./README.md");
  expect(codePath("README.md")).toBe("README.md");
  expect(codePath("src/")).toBe("src/");
  expect(codePath("web/src/Transcript.tsx")).toBe("web/src/Transcript.tsx");
});

test("codePath joins a path wrapped across lines inside the backticks", () => {
  expect(codePath("applications/sierra/swe-\nagent-mandarin/review-for-\nleo.md")).toBe("applications/sierra/swe-agent-mandarin/review-for-leo.md");
  expect(codePath("docs/\n  plan.md")).toBe("docs/plan.md");
});

test("codePath skips commands, urls, flags and plain words", () => {
  expect(codePath("bun run test")).toBeNull();
  expect(codePath("https://example.com/a.md")).toBeNull();
  expect(codePath("--no-verify")).toBeNull();
  expect(codePath("useState")).toBeNull();
  expect(codePath("..")).toBeNull();
  expect(codePath("")).toBeNull();
});

test("textPaths finds paths in prose, not urls or trailing dots", () => {
  expect(textPaths("Please read applications/sierra/review.md. It lists the form.")).toEqual([{ at: 12, path: "applications/sierra/review.md" }]);
  expect(textPaths("Saved to /Users/leo/out/report.pdf and ~/x/y.json")).toEqual([
    { at: 9, path: "/Users/leo/out/report.pdf" },
    { at: 39, path: "~/x/y.json" },
  ]);
  expect(textPaths("See https://example.com/docs/a.html for more")).toEqual([]);
  expect(textPaths("and/or the plan.md file")).toEqual([]);
  expect(textPaths("Saved in ~/Documents/cakes. The list is /Users/sam/notes/list.md, the tool ~/bin/tidy")).toEqual([
    { at: 9, path: "~/Documents/cakes" },
    { at: 40, path: "/Users/sam/notes/list.md" },
    { at: 75, path: "~/bin/tidy" },
  ]);
  expect(textPaths("Type /effort or go to /shop, 24/7, src/lib")).toEqual([]);
  expect(textPaths("no paths here")).toEqual([]);
});

test("fileFinder remembers found paths and rechecks missing ones after a while", async () => {
  let clock = 0;
  const asked: string[][] = [];
  const exists = new Set(["a.md"]);
  const find = fileFinder(async (paths) => { asked.push(paths); return paths.filter((p) => exists.has(p)); }, () => clock);
  expect([...await find(["a.md", "b.md"])]).toEqual(["a.md"]);
  expect([...await find(["a.md", "b.md"])]).toEqual(["a.md"]);
  expect(asked).toEqual([["a.md", "b.md"]]);
  exists.add("b.md");
  clock = 20_000;
  expect([...await find(["a.md", "b.md"])]).toEqual(["a.md", "b.md"]);
  expect(asked[1]).toEqual(["b.md"]);
});

test("fileFinder: calls made together share one request, and a path on its way is not asked twice", async () => {
  const asked: string[][] = [];
  const find = fileFinder(async (paths) => { asked.push(paths); return paths.filter((p) => p !== "b.md"); });
  const [one, two] = await Promise.all([find(["a.md", "b.md"]), find(["b.md", "c.md"])]);
  expect([...one]).toEqual(["a.md"]);
  expect([...two]).toEqual(["c.md"]);
  expect(asked).toEqual([["a.md", "b.md", "c.md"]]);
  // Later calls start a new batch; the answers are remembered.
  expect([...await find(["c.md", "d.md"])]).toEqual(["c.md", "d.md"]);
  expect(asked[1]).toEqual(["d.md"]);
});

test("fileFinder: more paths than one request takes go in chunks, and all of them can be found", async () => {
  const asked: string[][] = [];
  const find = fileFinder(async (paths) => { asked.push(paths); return paths.slice(0, 200).filter((p) => p.startsWith("y")); });
  const paths = Array.from({ length: 450 }, (_, i) => `${i % 2 ? "y" : "n"}${i}.md`);
  const hit = await find(paths);
  expect(asked.map((a) => a.length)).toEqual([200, 200, 50]);
  expect(hit.size).toBe(225);
  // Nothing marked missing without an answer: a failed chunk is asked again next time.
  let fail = true;
  const asked2: string[][] = [];
  const find2 = fileFinder(async (p) => { asked2.push(p); if (fail && p[0] === "y200.md") throw new Error("down"); return p; });
  const all = Array.from({ length: 250 }, (_, i) => `y${i}.md`);
  expect((await find2(all)).size).toBe(200);
  fail = false;
  expect((await find2(all)).size).toBe(250);
  expect(asked2[2]).toEqual(all.slice(200));
});

test("splitPathLabel keeps the file name of a one-path step label", () => {
  expect(splitPathLabel("Read: /tmp/ckanban-chatux/user-iphone-chat.png")).toEqual({ lead: "Read: ", dir: "/tmp/ckanban-chatux/", file: "user-iphone-chat.png" });
  expect(splitPathLabel("Edit: web/src/app/styles.css")).toEqual({ lead: "Edit: ", dir: "web/src/app/", file: "styles.css" });
  expect(splitPathLabel("Read: ~/notes/plan.md")).toEqual({ lead: "Read: ", dir: "~/notes/", file: "plan.md" });
  expect(splitPathLabel("Read: /a")).toEqual({ lead: "Read: ", dir: "/", file: "a" });
});

test("splitPathLabel leaves commands, urls, bare names and plain labels alone", () => {
  expect(splitPathLabel("Bash: cat /tmp/a/b.txt")).toBeNull();
  expect(splitPathLabel("WebFetch: https://example.com/a/b")).toBeNull();
  expect(splitPathLabel("Read: README.md")).toBeNull();
  expect(splitPathLabel("Glob: src/")).toBeNull();
  expect(splitPathLabel("TodoWrite")).toBeNull();
  // With spaces too, where only a file tool's argument is one path.
  expect(splitPathLabel("Bash: cp /tmp/a b/c.csv /tmp/d")).toBeNull();
  expect(splitPathLabel("Read: https://example.com/a b/c")).toBeNull();
});

test("splitPathLabel keeps the file name of a path with spaces", () => {
  expect(splitPathLabel("Read: /tmp/a b/seating plan.csv")).toEqual({ lead: "Read: ", dir: "/tmp/a b/", file: "seating plan.csv" });
  expect(splitPathLabel("Write: my folder/a.png")).toEqual({ lead: "Write: ", dir: "my folder/", file: "a.png" });
  expect(splitPathLabel("Edit: seating plan.csv")).toBeNull();
});

test("splitPathLabel keeps the file name of a path the server shortened", () => {
  // It loses its beginning at 120 letters, never its end.
  const dir = `…/${"d e/".repeat(27)}`;
  expect(splitPathLabel(`Read: ${dir}rules.rs`)).toEqual({ lead: "Read: ", dir, file: "rules.rs" });
  expect(splitPathLabel("Edit: …/📁 plans/seating plan.csv")).toEqual({ lead: "Edit: ", dir: "…/📁 plans/", file: "seating plan.csv" });
  const full = `/tmp/${"d".repeat(110)}/a.md`;
  expect(full.length).toBe(120);
  expect(splitPathLabel(`Write: ${full}`)).toEqual({ lead: "Write: ", dir: full.slice(0, -4), file: "a.md" });
});

test("splitPathLabel leaves a long Bash label alone", () => {
  // The server cuts the argument at 120 units with no "…": the end of a cut command isn't a file name.
  const cmd = `S=/private/var/folders/xy/${"a".repeat(60)}/T/kanban-t_20261206_q99n-a00f/screens/run-check-and-more`.slice(0, 120);
  expect(splitPathLabel(`Bash: ${cmd}`)).toBeNull();
  expect(splitPathLabel("Bash: /usr/local/bin/thing")).toBeNull();
  expect(splitPathLabel("Grep: src/a/b.ts")).toBeNull();
  expect(splitPathLabel(`Write: /tmp/${"d".repeat(90)}/a.md`)).toEqual({ lead: "Write: ", dir: `/tmp/${"d".repeat(90)}/`, file: "a.md" });
});

test("splitFileName: keeps the end and type of a long name; a short name is whole", () => {
  expect(splitFileName("a31de214adcff7862bc9f7dfefa46701.jpg")).toEqual({ stem: "a31de214adcff7862bc9f7dfefa", tail: "46701.jpg" });
  expect(splitFileName("plan.md")).toEqual({ stem: "plan.md", tail: "" });
  expect(splitFileName("Makefile")).toEqual({ stem: "Makefile", tail: "" });
  expect(splitFileName("a-very-long-name-without-type")).toEqual({ stem: "a-very-long-name-without", tail: "-type" });
  const s = splitFileName("user-iphone-chat-screenshot.png");
  expect(s.stem + s.tail).toBe("user-iphone-chat-screenshot.png");
});
