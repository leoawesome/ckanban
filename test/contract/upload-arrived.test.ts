// How much of an upload has reached the board while it is on its way (GET /api/attachments/<upload id>/arrived): the
// page goes by this, and by the same count told as `upload.arrived` over the live events, before it gives up an upload
// that looks still (web/src/lib/steadyUpload.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { connect } from "node:net";
import { type Daemon, startDaemon, until } from "./daemon";

let d: Daemon;
beforeAll(async () => { d = await startDaemon({}); });
afterAll(async () => { await d?.stop(); });

const arrived = async (id: string) => (await (await fetch(`${d.url}/api/attachments/${id}/arrived`)).json() as { bytes: number | null }).bytes;

test("the board counts an upload while it arrives, and forgets it when it is saved or broken off", async () => {
  const { hostname, port, host } = new URL(d.url);
  const open = (id: string) => {
    const s = connect(Number(port), hostname);
    let answer = "";
    s.on("data", (b) => { answer += b; });
    s.on("error", () => {});
    s.write(`POST /api/attachments HTTP/1.1\r\nhost: ${host}\r\ncontent-type: application/octet-stream\r\nx-file-name: a.txt\r\nx-upload-id: ${id}\r\ncontent-length: 100\r\n\r\n`);
    return { s, answer: () => answer };
  };
  expect(await arrived("never-seen-1")).toBeNull();

  const a = open("slow-upload-1");
  a.s.write("x".repeat(40));
  await until(async () => (await arrived("slow-upload-1")) === 40);
  const live = new AbortController();
  let heard = "";
  void fetch(`${d.url}/api/events`, { signal: live.signal }).then(async (r) => { for await (const b of r.body!) heard += new TextDecoder().decode(b); }).catch(() => {});
  await until(() => heard.includes(`data: {"type":"upload.arrived","id":"slow-upload-1","bytes":40}`));
  live.abort();
  a.s.write("x".repeat(60));
  await until(() => a.answer().includes("201"));
  expect(a.answer()).toContain("/api/attachments/");
  expect(await arrived("slow-upload-1")).toBeNull();
  a.s.destroy();

  const b = open("cut-upload-22");
  b.s.write("x".repeat(10));
  await until(async () => (await arrived("cut-upload-22")) === 10);
  b.s.destroy();
  await until(async () => (await arrived("cut-upload-22")) === null);
}, 30_000);

test("an upload without an id, or with a bad one, is saved as before", async () => {
  for (const id of [null, "no", "a b c d e f g"]) {
    const r = await fetch(`${d.url}/api/attachments`, { method: "POST", body: "hello", headers: { "content-type": "application/octet-stream", "x-file-name": "a.txt", ...(id && { "x-upload-id": id }) } });
    expect(r.status).toBe(201);
  }
});
