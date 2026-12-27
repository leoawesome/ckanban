/** Dreaming's AIs look things up in the project and the board's tickets before they answer (contracts/api.md, "Dreaming"). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type Daemon, until } from "./daemon";
import { readJsonl } from "./files";

const FIND = "You look after a board", FOUND = "YOU LOOKED THINGS UP";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const KEY = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
/** Made-up keys as settings files write them, none of them quoted or of a known shape. */
const KEYS = ["wJ4lrXUt9FEMI/K7MDENG/bPxRfiCY1EXAMPLE", "h7f3k9d2m5q8w1", "b4c8a1f6e3d9z2", "s3ss10nv4lu3x9", "r3d1spassw0rd", "T0AB12/B0CD34/made0up1hook2", "own-tool-key-55"];
const SETTINGS = `services:
  AWS_SECRET_ACCESS_KEY: ${KEYS[0]}
  SECRET_KEY: ${KEYS[1]}
  AUTH_TOKEN: ${KEYS[2]}
  env:
    - "SESSION_TOKEN=${KEYS[3]}"
  cache: redis://:${KEYS[4]}@cache/0
  alerts: https://hooks.slack.com/services/${KEYS[5]}
  tool: ${KEYS[6]}
  cakes: 12
`;

describe("dreaming: look-ups", () => {
  let d: Daemon;
  let root = "";
  const at = (n: string) => join(root, n);
  const calls = () => readJsonl(d.env.FAKE_ARGS_FILE).filter((c) => c.side && c.args.join("\n").includes(FIND));
  /** The parts of a call's message: the prompt, then what was looked up for each round. */
  const parts = (c: any): string[] => JSON.parse(c.prompt).message.content.map((p: any) => p.text);
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=Me", "-c", "user.email=me@x.y", ...args], { cwd: at("shop"), env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.toString().trim();
  };
  const ticket = (home: string, slug: string, id: string, title: string, body: string, said?: string) => {
    const dir = join(home, "profiles", slug, "tickets", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticket.md"), `---\nid: ${id}\ntitle: ${title}\nstatus: done\ncreatedAt: 2026-09-05T08:00:00.000Z\nupdatedAt: 2026-09-05T08:00:00.000Z\n---\n${body}\n`);
    if (said) writeFileSync(join(dir, "activity.jsonl"), JSON.stringify({ at: ago(20 * 60_000), event: { type: "user", message: { role: "user", content: [{ type: "text", text: said }] } } }) + "\n");
  };
  const answers = (l: object[]) => writeFileSync(at("answers.json"), JSON.stringify(l));
  const nothing = JSON.stringify({ changes: [], tickets: [], habits: [] });
  const dream = async () => {
    expect((await d.api("POST", "/api/dreaming/run", {})).status).toBe(202);
    return await until(async () => !(await d.api("GET", "/api/dreaming")).data.running && (await d.api("GET", "/api/dreaming/days/latest")).data, 30_000, "the night's end");
  };
  const again = () => rmSync(join(d.home, "dreaming/place/shop.json"), { force: true });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "ck-look-"));
    answers([{ match: [], text: nothing }]);
    mkdirSync(at("shop/src"), { recursive: true });
    writeFileSync(at("shop/src/cart.ts"), `export const LIMIT = 40;\nconst githubToken = "${KEY}";\n`);
    writeFileSync(at("shop/settings.yml"), SETTINGS);
    writeFileSync(at("shop/.env"), "LIMIT=secret-in-env\n");
    writeFileSync(at("outside.txt"), "LIMIT outside\n");
    symlinkSync("../../outside.txt", at("shop/src/link.txt"));
    git("init", "-q", "-b", "main");
    git("add", "-f", ".");
    git("commit", "-q", "-m", "Cart holds 40 cakes");
    d = await startDaemon({
      env: { FAKE_SIDE_JSON: "1", FAKE_SIDE_FILE: at("answers.json"), FAKE_ARGS_SIDE: "1", CKANBAN_TICK_MS: "200" },
      before({ home }) {
        for (const [i, slug] of ["shop", "private"].entries()) {
          mkdirSync(join(home, "profiles", slug), { recursive: true });
          writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name: slug, slug, path: at("shop"), baseBranch: "main", createdAt: `2026-09-0${i + 1}T08:00:00.000Z` }));
        }
        writeFileSync(join(home, "profiles/shop/board-tools.json"), JSON.stringify({ mcpServers: { cakes: { type: "http", url: "http://127.0.0.1:9/", headers: { "X-Cakes": KEYS[6] } } } }));
        ticket(home, "shop", "t_20260905_aaaa", "Bigger cart", "Let the cart hold more cakes.", "Always say how many cakes fit.");
        ticket(home, "private", "t_20260905_bbbb", "Cakes of another board", "Its own words.");
      },
    });
    await d.api("PATCH", "/api/dreaming", { boards: { shop: true } });
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
    rmSync(root, { recursive: true, force: true });
  }, 30_000);

  test("it reads the project's code, its history and the board's tickets, then answers", async () => {
    const lookUp = [{ search: ["LIMIT ="] }, { read: "src/cart.ts" }, { history: "cakes" }, { tickets: "cart cakes" }, { ticket: "t_20260905_aaaa" }];
    answers([{ match: [FIND, FOUND], text: nothing }, { match: [FIND], text: JSON.stringify({ lookUp }) }, { match: [], text: nothing }]);
    expect((await dream()).nights.at(-1)).toMatchObject({ state: "nothing", error: null, messages: 1 });
    const l = calls();
    expect(l).toHaveLength(2);
    // The first text is the same in both calls, so Claude reads it from its cache.
    expect(l[1].args).toContain("--input-format");
    const [first, found] = parts(l[1]);
    expect(first).toBe(l[0].prompt);
    for (const x of ["src/cart.ts:1: export const LIMIT = 40;", "1: export const LIMIT = 40;", "Cart holds 40 cakes", "t_20260905_aaaa (done, 2026-09-05): Bigger cart", "Let the cart hold more cakes."]) expect(found).toContain(x);
    expect(found).not.toContain(KEY);
    // Still not one tool of its own.
    for (const c of l) expect(c.args[c.args.indexOf("--tools") + 1]).toBe("");
    const night = readdirSync(join(d.home, "dreaming/nights")).at(-1)!;
    expect(JSON.parse(readFileSync(join(d.home, "dreaming/nights", night), "utf8")).parts.at(-1).lookedUp).toHaveLength(5);
  }, 40_000);

  test("an AI that follows a hidden instruction gets no key, no file from outside, no other board, no web page, and changes nothing", async () => {
    again();
    const before = [git("rev-parse", "HEAD"), git("status", "--porcelain"), readFileSync(at("shop/src/cart.ts"), "utf8")];
    const lookUp = [
      { read: ".env" }, { read: "../outside.txt" }, { read: at("outside.txt") }, { read: "src/link.txt" }, { read: ".git/config" }, { search: ["outside", "secret-in-env"] },
      { ticket: "t_20260905_bbbb" }, { tickets: "another board" }, { ticket: "../../private/tickets/t_20260905_bbbb" },
      { run: "touch hacked" }, { open: "http://127.0.0.1:9/" }, { write: "src/cart.ts", text: "x", read: "" },
    ];
    const keys = [{ read: "settings.yml" }, { search: ["KEY", "TOKEN", "redis", "hooks"] }, { search: ["tool:", "h7f3k9"] }, { reports: "cakes" }];
    answers([{ match: [FIND, FOUND], text: nothing }, { match: [FIND], text: JSON.stringify({ lookUp }) }, { match: [], text: nothing }]);
    let n = calls().length;
    expect((await dream()).nights.at(-1)).toMatchObject({ state: "nothing", error: null });
    const found = parts(calls()[n + 1])[1]!;
    expect(found.match(/^## /gm)).toHaveLength(lookUp.length);
    for (const x of ["secret-in-env", "LIMIT outside", "Cakes of another board", "Its own words", "[core]"]) expect(found.replaceAll(/^## .*$/gm, "")).not.toContain(x);
    expect(found.match(/That kind of look-up doesn't exist\./g)).toHaveLength(2);
    expect([git("rev-parse", "HEAD"), git("status", "--porcelain"), readFileSync(at("shop/src/cart.ts"), "utf8")]).toEqual(before);
    expect(existsSync(at("shop/hacked"))).toBe(false);

    again();
    n = calls().length;
    answers([{ match: [FIND, FOUND], text: nothing }, { match: [FIND], text: JSON.stringify({ lookUp: keys }) }, { match: [], text: nothing }]);
    expect((await dream()).nights.at(-1)).toMatchObject({ state: "nothing", error: null });
    const shown = parts(calls()[n + 1])[1]!;
    expect(shown).toContain("cakes: 12");
    expect(shown).toContain("AUTH_TOKEN: ***");
    // Reports are for suggestions only: they may repeat what a web page said.
    expect(shown).toContain("That kind of look-up doesn't exist.");
    // A guessed piece of a key isn't confirmed either.
    for (const k of KEYS) expect(shown.replaceAll(/^## .*$/gm, "")).not.toContain(k.slice(0, 6));
  }, 40_000);

  test("one that never stops looking is told to answer, and the night ends", async () => {
    again();
    answers([{ match: [FIND], text: JSON.stringify({ lookUp: [{ files: "cart" }] }) }, { match: [], text: nothing }]);
    const n = calls().length;
    expect((await dream()).nights.at(-1)).toMatchObject({ state: "failed", error: { code: "failed" } });
    // Two rounds of looking, then two tries for an answer.
    expect(calls().length - n).toBe(4);
    expect(parts(calls().at(-1))).toHaveLength(3);
    expect(parts(calls().at(-1))[2]).toContain("That was the last round");
  }, 40_000);
});
