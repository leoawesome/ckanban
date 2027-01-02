import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { pageKey, preparePage, prunePages } from "../test/fixtures/trial-page";
import { trialTests } from "./test-plan";

function put(root: string, file: string, text = "a") {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const inputs = ["web/src/a.ts", "web/public/icon.png", "web/index.html", "web/share.html", "web/package.json",
  "web/bun.lockb", "web/vite.config.ts", "web/tsconfig.json", "rust/board/crates/prompts/src/team/role-faces.json"];
function copy() {
  const root = mkdtempSync(join(tmpdir(), "trial-page-"));
  for (const file of inputs) put(root, file, file.endsWith(".json") ? "{}" : "a");
  return root;
}

test("a named folder gets its page before workers start, and other tests still run after a build failure", async () => {
  const root = copy();
  try {
    const vite = put(root, "web/node_modules/.bin/vite", `#!/bin/sh
if [ -f broken ]; then exit 1; fi
mkdir -p "$3"
touch "$3/index.html" "$3/share.html"
`);
    chmodSync(vite, 0o755);
    put(root, "test/fixtures/web-trial.ts", "export const ok = true");
    put(root, "test/contract/shop.test.ts", `import { test, expect } from "bun:test";
import { ok } from "../fixtures/web-trial";
test("shop", () => expect(ok && !!process.env.CKANBAN_TRIAL_PAGE).toBe(true));`);
    put(root, "test/contract/plain.test.ts", 'import { test } from "bun:test"; test("plain", () => {});');
    const run = async (...paths: string[]) => {
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "test.ts"), ...paths], { cwd: root,
        env: { ...process.env, CKANBAN_TEST_NO_RUST_BUILD: "1", CHROME_PATH: process.execPath,
          CKANBAN_TEST_PAGE_CACHE: join(root, "pages"), CKANBAN_TRIAL_PAGE: "" }, stderr: "pipe", stdout: "pipe" });
      const [code, err, out] = await Promise.all([p.exited, new Response(p.stderr).text(), new Response(p.stdout).text()]);
      return { code, log: err + out };
    };
    const cold = await run("./test/contract");
    expect(cold.log).toContain("Trial page built");
    expect(cold.code).toBe(0);
    const cached = join(root, "pages", await pageKey(root));
    utimesSync(cached, 1, 1);
    expect((await run("test/contract/shop.test.ts")).log).toContain("Trial page reused");
    expect(statSync(cached).mtimeMs).toBeGreaterThan(1000);
    put(root, "web/broken");
    put(root, "web/share.html", "b");
    const failed = await run("./test/contract/shop.test.ts", "./test/contract/plain.test.ts");
    expect(failed.code).toBe(1);
    expect(failed.log).toContain("(pass) plain");
    expect(failed.log).toContain("shop.test.ts");
    expect(failed.log).not.toContain("(fail) shop");
    expect((await run("./test/contract/plain.test.ts")).code).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("full, related, named and folder runs select only tests importing the trial, including through helpers", () => {
  const a = "test/contract/new.test.ts", b = "test/contract/store.test.ts", c = "test/contract/other.test.ts";
  const files = new Map([
    [a, 'import { startTrial } from "../fixtures/web-trial";'],
    ["test/contract/helper.ts", 'import { startTrial } from "../fixtures/web-trial.ts";'],
    [b, 'import { open } from "./helper";'],
    [c, 'import { open } from "./other";'],
  ]);
  const select = (...paths: string[]) => trialTests(process.cwd(), paths, files);
  expect(select("./web/src", "./scripts", "./test")).toEqual([a, b]);
  expect(select("--changed=main", "--path-ignore-patterns=**/test/contract/**", "./" + b, "./" + c)).toEqual([b]);
  expect(select("./test/contract/")).toEqual([a, b]);
  expect(select(a, "./" + c)).toEqual([a]);
  expect(select(c)).toEqual([]);
  expect(select("--changed=main")).toEqual([]);
});

test("page keys follow input bytes across copies, ignoring dates and installed packages", async () => {
  const a = copy(), b = copy();
  try {
    const key = await pageKey(a);
    put(b, "web/node_modules/pkg/index.js");
    put(b, "web/src/node_modules/pkg/index.js");
    utimesSync(join(b, "web/index.html"), 1, 1);
    expect(await pageKey(b)).toBe(key);
    for (const file of inputs) {
      const path = put(b, file, "b");
      expect(await pageKey(b)).not.toBe(key);
      writeFileSync(path, file.endsWith(".json") ? "{}" : "a");
    }
    expect(await pageKey(b)).toBe(key);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("cleanup keeps at least six builds, every recently used page, and unrelated files", () => {
  const root = copy();
  try {
    const page = (i: number) => join(root, String(i).padStart(64, "0"));
    for (let i = 0; i < 9; i++) {
      mkdirSync(page(i));
      utimesSync(page(i), i, i);
    }
    prunePages(root);
    expect(existsSync(page(2))).toBe(false);
    expect(existsSync(page(3))).toBe(true);
    for (let i = 3; i < 10; i++) {
      mkdirSync(page(i), { recursive: true });
      utimesSync(page(i), new Date(), new Date());
    }
    prunePages(root);
    for (let i = 3; i < 10; i++) expect(existsSync(page(i))).toBe(true);
    expect(existsSync(join(root, "web/index.html"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stopping a build frees the lock for a direct trial", async () => {
  const root = copy();
  const previous = process.env.CKANBAN_TEST_PAGE_CACHE;
  process.env.CKANBAN_TEST_PAGE_CACHE = join(root, "pages");
  try {
    const vite = put(root, "web/node_modules/.bin/vite", `#!/bin/sh
touch started
exec /bin/sleep 20
`);
    chmodSync(vite, 0o755);
    const controller = new AbortController();
    const build = preparePage(root, controller.signal);
    const until = Date.now() + 5000;
    while (!existsSync(join(root, "web/started")) && Date.now() < until) await Bun.sleep(10);
    controller.abort();
    await expect(build).rejects.toThrow();
    expect(existsSync(join(root, "web/started"))).toBe(true);
    writeFileSync(vite, '#!/bin/sh\ntouch "$3/index.html" "$3/share.html"\n');
    expect((await preparePage(root)).built).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.CKANBAN_TEST_PAGE_CACHE;
    else process.env.CKANBAN_TEST_PAGE_CACHE = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
