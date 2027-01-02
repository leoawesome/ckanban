import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { startDaemon, until } from "./daemon";
import { comesIn, share, shareBoard, ticket } from "./share";

const base = "/api/speech";
const cli = readFileSync(join(import.meta.dir, "speech-fixture.sh"));
function wav(sample = 4) {
  const b = Buffer.alloc(46);
  b.write("RIFF");
  b.writeUInt32LE(38, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(2, 40);
  b[44] = sample;
  return b;
}

async function withSpeech(check: (d: Awaited<ReturnType<typeof startDaemon>>) => Promise<void>) {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: req => new Response(new URL(req.url).pathname === "/cli" ? cli : "tiny-model"),
  });
  const d = await startDaemon({ env: { CKANBAN_SPEECH_TEST_PORT: String(server.port) } });
  try {
    await d.api("POST", base + "/download");
    await until(async () => (await d.api("GET", base)).data.state === "ready");
    await check(d);
  } finally {
    server.stop(true);
    await d.stop();
  }
}

for (const retry of [true, false]) {
  test(retry ? "retry replaces a stalled speech upload even at capacity" : "stalled speech uploads expire and return all five places", () => withSpeech(async d => {
    const paths = Array.from({ length: 5 }, () => base + "/text/" + crypto.randomUUID());
    const put = (path: string) => fetch(d.url + path, {
      method: "PUT", body: wav(), headers: { "Content-Type": "audio/wav" },
    });
    const answers = paths.map(() => "");
    const sockets = paths.map((path, i) => {
      const socket = connect(d.port, "127.0.0.1");
      socket.on("error", () => {});
      socket.on("data", chunk => { answers[i] += chunk.toString(); });
      socket.write(`PUT ${path} HTTP/1.1\r\nHost: 127.0.0.1:${d.port}\r\nContent-Type: audio/wav\r\nContent-Length: 46\r\n\r\nR`);
      return socket;
    });
    try {
      await Promise.all(paths.map(path => until(async () => (await d.api("GET", path)).data.state === "waiting")));
      expect((await put(base + "/text/" + crypto.randomUUID())).status).toBe(429);
      if (retry) {
        expect((await put(paths[0])).status).toBe(202);
        await until(async () => (await d.api("GET", paths[0])).data.state === "done", 4000, "replacement finished");
        expect((await d.api("GET", paths[0])).data.text).toBe("Paper boats.");
        await until(() => answers[0].includes("404"));
      } else {
        await until(() => answers.every(a => a.includes("408")), 4000, "all uploads timed out");
        for (const [i, path] of paths.entries()) {
          expect(answers[i]).toContain('"code":"uploadTimeout"');
          expect(answers[i]).toContain('"error":"The recording');
          expect((await d.api("GET", path)).data.code).toBe("gone");
        }
        await Promise.all(paths.map(async path => expect((await put(path)).status).toBe(202)));
      }
    } finally {
      for (const socket of sockets) socket.destroy();
    }
  }), 20000);
}

test("speech detects a missing or short model and repairs it without restarting", () => withSpeech(async d => {
  const model = join(d.home, "speech-test", "ggml-large-v3-turbo-q5_0.bin");
  for (const damage of [() => unlinkSync(model), () => writeFileSync(model, "tiny")]) {
    damage();
    const path = base + "/text/" + crypto.randomUUID();
    await fetch(d.url + path, { method: "PUT", body: wav(), headers: { "Content-Type": "audio/wav" } });
    await until(async () => ["failed", "done"].includes((await d.api("GET", path)).data.state));
    expect((await d.api("GET", base)).data.state).toBe("failed");
    expect((await d.api("GET", path)).data.state).toBe("failed");
    await d.api("POST", base + "/download");
    await until(async () => (await d.api("GET", base)).data.state === "ready");
    expect(readFileSync(model, "utf8")).toBe("tiny-model");
  }
}), 20000);

test("speech resumes after a restart, checks both files and owns just one recording at a time", async () => {
  const ranges: (string | null)[] = [];
  let programs = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/cli") {
        programs++;
        return new Response(cli);
      }
      ranges.push(req.headers.get("range"));
      if (ranges.length === 1) return new Response("tiny");
      if (ranges.length === 2) return new Response("-model", { status: 206, headers: { "Content-Range": "bytes 4-9/10" } });
      return new Response("wrong-file");
    },
  });
  const d = await startDaemon({ env: { CKANBAN_SPEECH_TEST_PORT: String(server.port) } });
  const dir = join(d.home, "speech-test");
  const files = () => readdirSync(dir).filter(n => n.startsWith("recording-"));
  const url = () => base + "/text/" + crypto.randomUUID();
  const put = async (path: string, body = wav(), type = "audio/wav") => {
    const r = await fetch(d.url + path, { method: "PUT", body, headers: { "Content-Type": type } });
    return { status: r.status, ...await r.json() };
  };
  const wait = (state: string, path = base) => until(async () => {
    const r = await d.api("GET", path);
    return r.data?.state === state && r.data;
  }, 10000, state);
  const download = async () => expect((await d.api("POST", base + "/download")).status).toBe(202);
  const restart = async () => { d.kill(); await d.respawn(); };
  try {
    expect((await d.api("GET", base)).data).toEqual({ state: "missing", bytes: 0, total: cli.length + 10 });
    expect((await put(url())).code).toBe("notReady");
    await download();
    await wait("failed");
    const stale = join(dir, "recording-stale.wav");
    writeFileSync(stale, wav());
    await restart();
    expect(existsSync(stale)).toBe(false);
    expect((await wait("missing")).bytes).toBe(cli.length + 4);
    await download();
    await wait("ready");
    await download();
    expect(programs).toBe(1);
    expect(ranges).toEqual([null, "bytes=4-"]);
    expect((await put(url(), wav(), "audio/mp4")).status).toBe(415);
    expect((await put(url(), wav().subarray(0, 44))).code).toBe("sound");
    expect((await put(url(), Buffer.alloc(9600045))).code).toBe("tooLong");
    // No final zero chunk. Both the size refusal and a stop must work while
    // the client still has the connection open and has more data to send.
    for (const cancel of [false, true]) {
      const path = url();
      const client = connect(d.port, "127.0.0.1");
      try {
        let answer = "";
        client.on("data", b => { answer += b.toString(); });
        client.on("error", () => {}); // the server may close on an oversized body
        client.write(`PUT ${path} HTTP/1.1\r\nHost: 127.0.0.1:${d.port}\r\nContent-Type: audio/wav\r\nTransfer-Encoding: chunked\r\n\r\n`);
        const n = cancel ? 46 : 9600045;
        client.write(n.toString(16) + "\r\n");
        client.write(cancel ? wav() : Buffer.alloc(n));
        client.write("\r\n");
        if (cancel) {
          await wait("waiting", path);
          expect((await d.api("DELETE", path)).status).toBe(204);
        }
        await until(() => answer.includes(cancel ? "404" : "413"), 5000, "early upload refusal");
        expect((await d.api("GET", path)).data.code).toBe("gone");
        expect(files()).toEqual([]);
      } finally { client.destroy(); }
    }
    const quiet = url();
    expect((await put(quiet, wav(0))).status).toBe(202);
    expect((await wait("done", quiet)).text).toBe("");
    expect(files()).toEqual([]);
    const first = url();
    expect((await put(first, wav(1))).status).toBe(202);
    await wait("working", first);
    await until(() => files().length === 1);
    expect(statSync(join(dir, files()[0])).mode & 0o777).toBe(0o600);
    expect((await put(first)).state).toBe("working");
    const queue = [url(), url(), url(), url()];
    for (const path of queue) expect((await put(path)).state).toBe("waiting");
    expect((await put(url())).code).toBe("busy");
    expect(files()).toHaveLength(1);
    expect((await put(queue[0], wav(2))).state).toBe("waiting");
    for (const path of [queue[3], first, first]) {
      expect((await d.api("DELETE", path)).status).toBe(204);
      expect((await d.api("GET", path)).data.code).toBe("gone");
    }
    for (const path of queue.slice(0, 3)) expect((await wait("done", path)).text).toBe("Paper boats.");
    expect((await put(queue[0], wav(2))).state).toBe("done");
    const again = url();
    await put(again, wav(2));
    await wait("failed", again);
    expect(files()).toEqual([]);
    await put(again, wav(3));
    expect((await wait("done", again)).text).toBe("");
    expect(files()).toEqual([]);
    expect(d.log()).not.toContain("Paper boats.");
    const exe = join(dir, "whisper-cli");
    writeFileSync(exe, Buffer.alloc(cli.length));
    await restart();
    await wait("failed");
    expect(existsSync(exe)).toBe(false);
    expect((await d.api("GET", again)).data.code).toBe("gone");
    const model = join(dir, "ggml-large-v3-turbo-q5_0.bin");
    writeFileSync(model, "wrong-file");
    await download();
    await wait("failed");
    expect(existsSync(model)).toBe(false);
    await download();
    await wait("failed");
    expect(ranges.length).toBe(3);
    expect(existsSync(model + ".part")).toBe(false);
  } finally {
    server.stop(true);
    await d.stop();
  }
}, 60000);

test("speech warms during checking and again behind ready on restart, even if warm-up times out", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: req => new Response(new URL(req.url).pathname === "/cli" ? cli : "tiny-model"),
  });
  const d = await startDaemon({ env: { CKANBAN_SPEECH_TEST_PORT: String(server.port), SLOW_WARMUP: "1" } });
  const marker = join(d.home, "speech-test", "warm-ups");
  const state = async () => (await d.api("GET", base)).data.state;
  try {
    await d.api("POST", base + "/download");
    await until(async () => existsSync(marker) || await state() === "ready");
    expect(await state()).toBe("checking");
    await until(async () => await state() === "ready", 5000);
    expect(readFileSync(marker, "utf8")).toBe("warm\n");
    d.kill();
    await d.respawn();
    await until(() => readFileSync(marker, "utf8") === "warm\nwarm\n");
    expect(await state()).toBe("ready");
    const path = base + "/text/" + crypto.randomUUID();
    await fetch(d.url + path, { method: "PUT", body: wav(), headers: { "Content-Type": "audio/wav" } });
    expect((await d.api("GET", path)).data.state).toBe("waiting");
    await until(async () => (await d.api("GET", path)).data.state === "done", 5000);
    expect(readFileSync(marker, "utf8")).toBe("warm\nwarm\n");
  } finally {
    server.stop(true);
    await d.stop();
  }
}, 20000);

test("a share cookie allows the owner on the board port while speech is absent on the share port", async () => {
  const b = await shareBoard("Garden", { env: { CKANBAN_SPEECH_TEST_PORT: "1" } });
  try {
    const id = await ticket(b, "Plant herbs");
    const guest = await comesIn(b, id, await share(b, id), "River");
    const path = base + "/text/" + crypto.randomUUID();
    for (const [method, route, status] of [["GET", base, 200], ["POST", base + "/download", 202], ["PUT", path, 409], ["GET", path, 404], ["DELETE", path, 204]] as const) {
      expect((await guest.call(method, route)).status).toBe(404);
      expect((await b.d.api(method, route, undefined, { cookie: guest.cookie })).status).toBe(status);
    }
  } finally {
    await b.stop();
  }
}, 60000);
