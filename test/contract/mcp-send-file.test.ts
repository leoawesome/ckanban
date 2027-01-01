// Outside-in contract: send_file from a ticket's own run or chat (contracts/cli.md section 6, contracts/api.md
// "POST .../send-file"). The file is copied into the board's attachments and the tool answer carries the board link
// the ticket chat shows as a file card (a PDF) or an inline photo (a PNG). Files outside the ticket's own folders,
// hidden files and other tickets are refused with a reason and what to do instead.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon } from "./daemon";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { mp4 } from "./mp4";
import { type Mcp, startMcp } from "./mcp";

const SLUG = "sendfile";
const P = `/api/profiles/${SLUG}`;
let d: Daemon;
let run: Mcp;
let user: Mcp;
let host: string;
let other: string;
let outputs: string;

const PDF = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const LINK = /\[([^\]\n]+)\]\(\/api\/attachments\/([0-9a-f]{32}\.[a-z]+)\)/;

const newTicket = async (title: string): Promise<string> => {
  const r = await d.api("POST", `${P}/tickets`, { title });
  expect(r.status).toBe(201);
  return r.data.id;
};
const outputsOf = (id: string) => join(d.home, "profiles", SLUG, "tickets", id, "outputs");

beforeAll(async () => {
  d = await startDaemon();
  expect((await d.api("POST", "/api/profiles", { name: "Sendfile", path: d.project })).status).toBe(201);
  host = await newTicket("Quotation for a customer");
  other = await newTicket("Someone else's ticket");
  outputs = outputsOf(host);
  mkdirSync(outputs, { recursive: true });
  writeFileSync(join(outputs, "quote.pdf"), PDF);
  writeFileSync(join(outputs, "room.png"), PNG);
  mkdirSync(outputsOf(other), { recursive: true });
  writeFileSync(join(outputsOf(other), "theirs.pdf"), PDF);
  run = await startMcp(d, { env: { MCP_TOOL_TIMEOUT: "6000", CKANBAN_TICKET: `${SLUG}/${host}` } });
  user = await startMcp(d, { env: { MCP_TOOL_TIMEOUT: "6000" } });
}, 60_000);

afterAll(async () => {
  await run?.close();
  await user?.close();
  await d?.stop();
}, 30_000);

describe("send_file from a ticket run", () => {
  test("an mp4 over 25 MB is posted and comes back the same; words called .mp4 and a big PDF are refused", async () => {
    const film = mp4("vide", 30 * 1024 * 1024);
    writeFileSync(join(outputs, "order.mp4"), film);
    const r = await run.call("send_file", { path: join(outputs, "order.mp4") });
    expect(r.isError).toBe(false);
    const got = await fetch(`${d.url}/api/attachments/${r.text.match(/([0-9a-f]{32}\.mp4)/)![1]}`);
    expect(got.headers.get("content-type")).toBe("video/mp4");
    expect(film.equals(Buffer.from(await got.arrayBuffer()))).toBe(true);
    writeFileSync(join(outputs, "words.mp4"), "just words");
    const words = await run.call("send_file", { path: join(outputs, "words.mp4") });
    expect([words.isError, words.text]).toEqual([true, expect.stringContaining("file is not a valid MP4 video")]);
    writeFileSync(join(outputs, "big.pdf"), Buffer.concat([PDF, Buffer.alloc(26 * 1024 * 1024)]));
    const big = await run.call("send_file", { path: join(outputs, "big.pdf") });
    expect([big.isError, big.text]).toEqual([true, expect.stringContaining("the chat takes 25 MB at most")]);
  }, 30_000);

  test("a PDF in the outputs folder is posted as a board link with its caption", async () => {
    const r = await run.call("send_file", { path: join(outputs, "quote.pdf"), caption: "Quotation for Mrs Tan" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("in this ticket's chat");
    const m = r.text.match(LINK);
    expect(m).not.toBeNull();
    expect(m![1]).toBe("quote.pdf");
    expect(m![2]).toEndWith(".pdf");
    // The copy is the board's own: the same bytes, served even if the outputs file changes later.
    const res = await fetch(`${d.url}/api/attachments/${m![2]}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PDF)).toBe(true);
    writeFileSync(join(outputs, "quote.pdf"), "changed");
    expect(Buffer.from(await (await fetch(`${d.url}/api/attachments/${m![2]}`)).arrayBuffer()).equals(PDF)).toBe(true);
  });

  test("a PNG in the project folder is posted as a photo link", async () => {
    writeFileSync(join(d.project, "plan.png"), PNG);
    const r = await run.call("send_file", { path: join(d.project, "plan.png") });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/!\[plan\.png\]\(\/api\/attachments\/[0-9a-f]{32}\.png\)/);
  });

  test("a file outside the ticket's folders is refused with the reason and what to do", async () => {
    const r = await run.call("send_file", { path: "/etc/hosts" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("only posts files from this ticket's own folders");
    expect(r.text).toContain(outputs);
  });

  test("another ticket's outputs, a .. path and a link out of the folder are refused", async () => {
    const theirs = await run.call("send_file", { path: join(outputsOf(other), "theirs.pdf") });
    expect(theirs.isError).toBe(true);
    expect(theirs.text).toContain("only posts files from this ticket's own folders");
    const up = await run.call("send_file", { path: join(outputs, "..", "..", other, "outputs", "theirs.pdf") });
    expect(up.isError).toBe(true);
    expect(up.text).toContain("only posts files from this ticket's own folders");
    symlinkSync(join(outputsOf(other), "theirs.pdf"), join(outputs, "sneaky.pdf"));
    const link = await run.call("send_file", { path: join(outputs, "sneaky.pdf") });
    expect(link.isError).toBe(true);
    expect(link.text).toContain("only posts files from this ticket's own folders");
  });

  test("hidden files, folders, missing files and unsupported kinds are refused with a fallback", async () => {
    writeFileSync(join(d.project, ".env"), "SECRET=1\n");
    const hidden = await run.call("send_file", { path: join(d.project, ".env") });
    expect(hidden.isError).toBe(true);
    expect(hidden.text).toContain("Hidden files");
    const folder = await run.call("send_file", { path: outputs });
    expect(folder.isError).toBe(true);
    expect(folder.text).toContain("folder");
    const missing = await run.call("send_file", { path: join(outputs, "nope.pdf") });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("no such file");
    writeFileSync(join(outputs, "model.bin"), Buffer.from([0, 1, 2]));
    const odd = await run.call("send_file", { path: join(outputs, "model.bin") });
    expect(odd.isError).toBe(true);
    expect(odd.text).toContain("Outputs tab");
  });

  test("the run can't reach another ticket's chat through the board either", async () => {
    const r = await d.api("POST", `${P}/tickets/${other}/send-file`, { path: join(outputsOf(other), "theirs.pdf") }, { "x-ckanban-run": `${SLUG}/${host}` });
    expect(r.status).toBe(403);
    // Nobody but the ticket's own run or chat posts a file into it.
    const userCall = await d.api("POST", `${P}/tickets/${host}/send-file`, { path: join(outputs, "room.png") });
    expect(userCall.status).toBe(403);
  });
});

describe("send_file outside a ticket", () => {
  test("the user's own Claude gets the reason and what to do instead", async () => {
    const r = await user.call("send_file", { path: "/etc/hosts" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("send_file works in a ticket's run and a ticket's chat");
    expect(r.text).toContain("/etc/hosts");
  });
});
