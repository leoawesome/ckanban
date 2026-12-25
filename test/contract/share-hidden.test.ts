// Outside-in contract: no key reaches a colleague (contracts/api.md "Sharing a ticket", Masking), and only the files the
// contract names open. The chat, a step, a change, a text file, the live stream, and a reply that is typed in pieces.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { settled, sh, view } from "./runs";
import { type Colleague, comesIn, KEY, share, type ShareBoard, shareBoard, T, ticket, user } from "./share";

let b: ShareBoard;
let id: string;
let maya: Colleague;
let dir: string;
let raw = "";
const SAVED = "zq-saved-value-7781";
const BEARER = "tok4bearer9qwerty8";
const BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
const PEM = `-----BEGIN PRIVATE KEY-----\n${BODY}\nq83vEjRWeJASNFZ4kBI0\n-----END PRIVATE KEY-----`;
const ALL = `saved ${SAVED}\nPAYMENT_KEY=abc123\nAuthorization: Bearer ${BEARER}\n${PEM}\nafter the key`;
const SECRETS = [SAVED, "abc123", BEARER, BODY, "q83vEjRWeJASNFZ4kBI0"];
const NOPE = '{"error":"not found"}';
/** Nothing of a secret, not even its first part. */
const clean = (text: string, what: string) => {
  for (const s of SECRETS) expect([what, s, text.includes(s) || (s.length > 12 && text.includes(s.slice(0, 9)))]).toEqual([what, s, false]);
};

beforeAll(async () => {
  b = await shareBoard("Hidden", {
    before: ({ project }) => {
      mkdirSync(join(project, "src"), { recursive: true });
      writeFileSync(join(project, ".gitignore"), ".env\nprivate/\n");
      writeFileSync(join(project, "src", "app.ts"), "export const app = 1;\n");
      for (const c of [["init", "-q", "-b", "main"], ["config", "user.name", "Contract"], ["config", "user.email", "contract@example.com"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) sh(["git", ...c], project);
    },
    env: { FAKE_DRAFT_MS: "60" },
  });
  expect((await user(b, "POST", "/api/passes", { kind: "key", name: "Pay", envName: "PAY_KEY", secret: SAVED })).status).toBeLessThan(300);
  const outside = join(b.root, "outside.txt");
  writeFileSync(outside, "outside the folder");
  const mark = b.s.set("keys", [{
    text: `Here it is:\n${ALL}`,
    drafts: ["Here: PAYMENT_", "KEY=ab", "c123 and ", SAVED.slice(0, 8), `${SAVED.slice(8)} then -----BEGIN PRIV`, "ATE KEY-----\nMIIEvQIBAD", "ANBgkqhkiG9w0BAQEFAASC\nq83vEjRW", "eJASNFZ4kBI0\n-----END PRIVATE", " KEY-----\ndone typing"],
    tools: [{ name: "Bash", input: { command: `curl -H 'Authorization: Bearer ${BEARER}' https://x.dev`, description: "Ask" }, result: ALL }],
    files: { "src/keys.ts": `// made\n${ALL}\n`, ".env": "PLAIN=visible-env-value", "private/notes.txt": "ignored words" },
    sh: [`ln -s ${outside} linked.txt`, `ln -s ${b.d.home} data`],
    outputs: { "result.txt": ALL, "sub/more.md": "# More" },
  }]);
  id = await ticket(b, "Payments", { body: `Pay it ${mark}`, mode: "auto" });
  maya = await comesIn(b, id, await share(b, id), "Maya");
  const st = await maya.follow();
  await until(() => st.all.some((e) => e.type === "share.people"), 5_000, "connected");
  expect((await user(b, "PATCH", T(b, id), { status: "ready" })).status).toBe(200);
  await settled(b.d, b.slug, id, (t) => t.runCount === 1);
  await until(() => st.all.some((e) => e.type === "activity" && JSON.stringify(e).includes("after the key")), 10_000, "the reply on the stream");
  const v = await view(b.d, b.slug, id);
  dir = v.worktree;
  expect(existsSync(join(dir, "src", "keys.ts"))).toBe(true);
  raw = st.raw();
  // What was typed so far, whole each time.
  const drafts = st.all.filter((e) => e.type === "draft").map((e) => JSON.stringify(e));
  expect(drafts.length).toBeGreaterThan(3);
  expect(drafts.some((x) => x.includes("***"))).toBe(true);
  for (const x of drafts) for (const part of ["abc1", "ab\"", "zq-saved", "MIIE", "q83v"]) expect([part, x.includes(part)]).toEqual([part, false]);
  st.close();
}, 120_000);
afterAll(() => b?.stop(), 30_000);

test("the live stream, the ticket, the chat, a step, a change and an output show ***", async () => {
  clean(raw, "the stream");
  expect(raw).toContain("after the key");
  expect(raw).not.toContain(b.d.home);
  const chat = await until(async () => {
    const r = await maya.get(`${T(b, id)}/conversation`);
    return r.text.includes("after the key") ? r.text : null;
  }, 10_000, "the chat");
  clean(chat, "the chat");
  expect(chat).toContain("***");
  const step = await maya.get(`${T(b, id)}/tool/${/"(tu_t0[^"]*)"/.exec(chat)?.[1] ?? "tu_t0"}`);
  expect(step.status).toBe(200);
  expect(step.text).toContain("after the key");
  clean(step.text, "the step");
  const diff = await maya.get(`${T(b, id)}/diff`);
  expect(diff.status).toBe(200);
  expect(diff.text).toContain("src/keys.ts");
  clean(diff.text, "the change");
  expect(diff.text).not.toContain("visible-env-value");
  const out = await maya.get(`${T(b, id)}/outputs/result.txt`);
  expect([out.status, out.text.endsWith("after the key")]).toEqual([200, true]);
  clean(out.text, "the output");
  for (const p of ["", "/usage", "/guests", "/simplified"]) clean((await maya.get(T(b, id) + p)).text, p);
  // The user still sees their own ticket as before.
  expect((await b.d.api("GET", `${T(b, id)}/tool/tu_t0`)).text).toContain(BODY);
}, 60_000);

test("files of the ticket's copy open as version history keeps them; .env, left-out files and links out don't", async () => {
  const file = (path: string, more = "") => maya.get(`${T(b, id)}/file?path=${encodeURIComponent(path)}${more}`);
  const keys = await file("src/keys.ts");
  expect(keys.status).toBe(200);
  expect(keys.data.root).toBe("ticket");
  clean(keys.text, "the file");
  expect(keys.text).not.toContain(dir);
  const plain = await file("src/keys.ts", "&raw=1");
  clean(plain.text, "the file as it is");
  expect(plain.headers["content-security-policy"]).toBe("sandbox");
  expect((await file("src/app.ts")).status).toBe(200);
  expect((await file(join(dir, "src/app.ts"))).status).toBe(200);
  for (const p of [".env", "private/notes.txt", "linked.txt", "data/shares.json", "data/cloudflare-key.json", "../README.md", join(b.root, "outside.txt"), join(b.d.home, "shares.json"), join(b.d.project, "src/app.ts"), ".git", ".git/config", "src", "nope.txt", "~/.ssh/id_rsa", "file:///etc/hosts"])
    for (const more of ["", "&raw=1"]) expect([p, (await file(p, more)).text]).toEqual([p, NOPE]);
  const found = (await maya.call("POST", `${T(b, id)}/find-files`, { paths: ["src/app.ts", ".env", "linked.txt", "private/notes.txt", "../README.md"] })).data;
  expect(found).toEqual({ found: { "src/app.ts": { root: "ticket", rel: "src/app.ts" } } });
}, 60_000);

test("what a colleague and the user write is masked for the others too", async () => {
  await maya.says(`My key is ${SAVED} and PAYMENT_KEY=abc123`, {});
  const seen = await maya.get(`${maya.base}/messages`);
  expect(seen.text).toContain("My key is");
  clean(seen.text, "the messages");
  await b.d.api("PATCH", T(b, id), { title: `Payments PAYMENT_KEY=abc123` });
  clean((await maya.get(T(b, id))).text, "the title");
}, 30_000);

test("a .env that version history doesn't leave out: its row stays in Changes, its lines show nowhere", async () => {
  const V = "visible-env-value";
  const mark = b.s.set("env", [{
    status: "done", summary: "Set it up.", text: "Set it up.",
    files: { "app/.env": `DB_HOST=db.internal\nDB_LOGIN=${V}\n`, "app/x.txt": "x\n" },
    outputs: { ".env": `DB_LOGIN=${V}`, "ok.txt": "fine" },
    tools: [
      { name: "Write", input: { file_path: "/x/app/.env", content: `DB_LOGIN=${V}` }, result: "written" },
      { name: "Edit", input: { file_path: "app/.env", old_string: V, new_string: `${V}2` }, result: `The file now holds ${V}2` },
      { name: "Read", input: { file_path: "app/.env" }, result: `1\t${V}` },
      { name: "Bash", input: { command: `echo DB_LOGIN=${V} >> app/.env && cat app/.env` }, result: `DB_LOGIN=${V}\nlast line` },
    ],
  }]);
  // The project leaves .env out only at its top here.
  writeFileSync(join(b.d.project, ".gitignore"), "/.env\nprivate/\n");
  sh(["git", "commit", "-qam", "ignore only the top one"], b.d.project);
  const t = await ticket(b, "Env", { body: `Set up ${mark}`, mode: "auto" });
  const ben = await comesIn(b, t, await share(b, t), "Ben");
  const st = await ben.follow();
  await until(() => st.all.some((e) => e.type === "share.people"), 5_000, "connected");
  await user(b, "PATCH", T(b, t), { status: "ready" });
  await settled(b.d, b.slug, t, (x) => x.runCount === 1);
  const d = await ben.get(`${T(b, t)}/diff`);
  expect(d.data.files.map((f: any) => [f.path, f.additions, f.hunks.length, f.holdsKeys ?? false])).toEqual([["app/.env", 2, 0, true], ["app/x.txt", 1, 1, false]]);
  const chat = await until(async () => {
    const r = await ben.get(`${T(b, t)}/conversation`);
    return r.text.includes("tu_t3") ? r.text : null;
  }, 10_000, "the steps");
  const steps = await Promise.all([0, 1, 2, 3].map((i) => ben.get(`${T(b, t)}/tool/tu_t${i}`)));
  expect(steps.map((s) => s.status)).toEqual([200, 200, 200, 200]);
  expect(steps[3].text).toContain("last line");
  for (const [what, text] of [["changes", d.text], ["chat", chat], ["stream", st.raw()], ...steps.map((s, i) => [`step ${i}`, s.text])]) expect([what, text.includes(V)]).toEqual([what, false]);
  expect((await ben.get(`${T(b, t)}/outputs`)).data.map((f: any) => f.name)).toEqual(["ok.txt"]);
  expect((await ben.get(`${T(b, t)}/outputs/.env`)).status).toBe(404);
  // The user still sees their own.
  expect((await b.d.api("GET", `${T(b, t)}/diff`)).text).toContain(V);
  st.close();
}, 90_000);

test("the board's own Cloudflare key and more kinds of keys are hidden, words about tokens aren't", async () => {
  const X = "aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY";
  const hidden = [KEY, `https://hooks.slack.com/services/T0AAAAAAA/B0AAAAAAA/${X}`, `1234567890:AA${X}x`, `lin_api_${X}`, `ntn_${X}`, `sbp_${"a1".repeat(20)}`, `vcp_${X}`, `dckr_pat_${X}`, `cfut_${X}`,
    `token: ${X}`, `aws_secret_access_key: ${X}`, `api-key: ${X}`, `X-Api-Key: ${X}`, `//registry.npmjs.org/:_authToken=${X}`, `machine x.dev login me password ${X}`];
  const shown = "token: color-primary-500, key: t_20261225_ab12";
  const t = await ticket(b, "More keys", { body: `${hidden.join(" end\n")} end\n${shown}` });
  const ben = await comesIn(b, t, await share(b, t), "Ben");
  const lines = (await ben.get(T(b, t))).data.body.split("\n") as string[];
  expect(lines.pop()).toBe(shown);
  hidden.forEach((k, i) => expect([k, lines[i].includes("***"), lines[i].includes(X.slice(0, 6)) || lines[i].includes(k.slice(-12))]).toEqual([k, true, false]));
}, 60_000);
