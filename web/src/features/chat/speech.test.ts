import { afterEach, expect, test } from "bun:test";
import { appendWords, saveWords, Speech, transcribe } from "./speech";
import { microphoneError, pcmWav, startRecording } from "./recording";
import { save, loadSaved } from "../../lib/drafts";

const original = new Map<object, Map<string, PropertyDescriptor | undefined>>();
function replace(obj: object, key: string, value: unknown) {
  if (!original.has(obj)) original.set(obj, new Map());
  original.get(obj)!.set(key, Object.getOwnPropertyDescriptor(obj, key));
  Object.defineProperty(obj, key, { configurable: true, value });
}
afterEach(() => {
  for (const [obj, props] of original) for (const [key, descriptor] of props) {
    if (descriptor) Object.defineProperty(obj, key, descriptor);
    else Reflect.deleteProperty(obj, key);
  }
  original.clear();
});

test("late words keep the original draft's recipient and leave other chats alone", () => {
  const data = new Map<string, string>();
  const store: Storage = {
    get length() { return data.size; },
    key: i => Array.from(data.keys())[i] ?? null,
    clear: () => data.clear(),
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: k => { data.delete(k); },
  };
  replace(globalThis, "localStorage", store);
  save(store, "a", { typed: "Before", face: "baker" });
  save(store, "b", "New");
  saveWords("a", "你好");
  expect(loadSaved<{ typed: string; face: string }>(store, "a")).toEqual({ typed: "Before 你好", face: "baker" });
  expect(loadSaved<string>(store, "b")).toBe("New");
  expect(appendWords("One\n", "two")).toBe("One\ntwo");
  expect(appendWords("One", "")).toBe("One");
});

test("mono PCM header, little endian samples and clipping", async () => {
  const wav = await pcmWav(new Float32Array([-2, 0, 1]));
  const data = new DataView(await wav.arrayBuffer());
  expect(wav.type).toBe("audio/wav");
  expect(data.getUint32(24, true)).toBe(16000);
  expect([20, 22, 34, 40, 44, 46, 48].map(i => data.getInt16(i, true))).toEqual([1, 1, 16, 6, -32768, 0, 32767]);
});

const gone = () => Response.json({ code: "gone", error: "Restarted" }, { status: 404 });
const working = () => Response.json({ state: "working" });
const sound = new Blob(["sound"]);
const now = async () => {};
function requests(replies: Response[]) {
  const calls: string[] = [];
  replace(globalThis, "fetch", (path: string, options: RequestInit) => {
    expect(path).toBe("/api/speech/text/same");
    if (options.method === "PUT") expect(options.body).toBe(sound);
    calls.push(options.method!);
    return replies.shift();
  });
  return calls;
}
test("gone resends once with the same id and bytes", async () => {
  const calls = requests([working(), gone(), working(), gone()]);
  await expect(transcribe("same", sound, new AbortController().signal, now)).rejects.toThrow("Restarted");
  expect(calls).toEqual(["PUT", "GET", "PUT", "GET"]);
});
test("waiting then silence adds no text", async () => {
  requests([Response.json({ state: "waiting" }), working(), Response.json({ state: "done", text: "" })]);
  expect(await transcribe("same", sound, new AbortController().signal, now)).toBe("");
});
test("cancel during polling prevents another request", async () => {
  const calls = requests([working()]);
  const abort = new AbortController();
  await expect(transcribe("same", sound, abort.signal, async () => abort.abort())).rejects.toThrow();
  expect(calls).toEqual(["PUT"]);
});

function microphone(types: string[] = [], audio = sound) {
  const track = { muted: false, type: "", readyState: "live", stop() { this.readyState = "ended"; } };
  replace(navigator, "mediaDevices", { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) });
  replace(globalThis, "MediaRecorder", class {
    static isTypeSupported(type: string) { return types.includes(type); }
    constructor(_: unknown, options: MediaRecorderOptions) { track.type = options.mimeType ?? ""; }
    ondataavailable!: (e: { data: Blob }) => void;
    onstop!: () => void;
    start() {}
    stop() { this.ondataavailable({ data: audio }); this.onstop(); }
  });
  return track;
}
test("permission granted after leaving releases the track", async () => {
  const track = microphone();
  const abort = new AbortController();
  const recording = startRecording(abort.signal, now);
  abort.abort();
  await expect(recording).rejects.toThrow();
  expect(track.readyState).toBe("ended");
});
for (const interruption of ["onmute", "onended", "limit"]) {
  test(interruption + " keeps audio and releases the microphone", async () => {
    const track = microphone();
    const timer = setTimeout;
    if (interruption === "limit") replace(globalThis, "setTimeout", (fn: () => void, ms: number) => timer(fn, ms === 300000 ? 0 : ms));
    const result = await startRecording(new AbortController().signal, () => {
      if (interruption !== "limit") (track as any)[interruption]();
    });
    expect(await result.text()).toEqual("sound");
    expect(track.readyState).toBe("ended");
  });
}
test("permission help distinguishes Safari and Chrome", () => {
  const denied = new DOMException("", "NotAllowedError");
  expect(microphoneError(denied, "Chrome Safari")).toContain("Chrome");
  expect(microphoneError(denied, "Mobile Safari")).toContain("Safari");
});

test("temporary status loss does not upload twice and a reply resets the grace period", async () => {
  let time = 0;
  replace(Date, "now", () => time);
  const gap = () => new Response("offline", { status: 502 });
  const calls = requests([working(), gap(), working(), gap(), Response.json({ state: "done", text: "yes" })]);
  expect(await transcribe("same", sound, new AbortController().signal, async () => { time += 12000; })).toBe("yes");
  expect(calls).toEqual(["PUT", "GET", "GET", "GET", "GET"]);
});

test("a prolonged outage eventually offers retry", async () => {
  let time = 0;
  replace(Date, "now", () => time);
  const calls = requests([working(), ...Array.from({ length: 3 }, () => Response.json({}, { status: 503 }))]);
  await expect(transcribe("same", sound, new AbortController().signal, async () => { time += 10000; })).rejects.toThrow();
  expect(calls).toHaveLength(4);
});

test("setup after notReady reuses the same WAV and draft without recording again", async () => {
  microphone([], new Blob(["voice"], { type: "audio/wav" }));
  replace(globalThis, "window", { isSecureContext: true, MediaRecorder, OfflineAudioContext: class {} });
  const replies = [Response.json({ state: "ready" }), Response.json({ code: "notReady" }, { status: 409 }),
    Response.json({ state: "ready" }),
    Response.json({ state: "done", text: "hello" })];
  const uploads: Blob[] = [];
  replace(globalThis, "fetch", (_: string, options: RequestInit) => {
    if (options.method === "PUT") uploads.push(options.body as Blob);
    return replies.shift();
  });
  const speech = Speech.forDraft("resume");
  let draft = "before";
  speech.receive = words => { draft = appendWords(draft, words); };
  speech.tap();
  await Bun.sleep(0);
  speech.stop!();
  await Bun.sleep(0);
  expect(speech.snapshot().kind).toBe("offer");
  await Speech.forDraft("resume").download();
  await Bun.sleep(0);
  expect(uploads).toHaveLength(2);
  expect(uploads[1]).toBe(uploads[0]);
  expect(draft).toBe("before hello");
});

for (const initial of [true, false]) {
  test("brief mute survives " + (initial ? "startup" : "mid-recording"), async () => {
    const track = microphone();
    track.muted = initial;
    setTimeout(() => { track.muted = false; (track as any).onunmute?.(); });
    let live = false;
    await startRecording(new AbortController().signal, stop => {
      if (!initial) {
        (track as any).onmute();
        (track as any).onunmute?.();
      }
      live = track.readyState === "live";
      stop();
    });
    expect(live).toBe(true);
  });
}

for (const types of [["audio/webm;codecs=opus", "audio/mp4"], ["audio/mp4"]]) {
  test("selects " + types[0], async () => {
    const track = microphone(types);
    await startRecording(new AbortController().signal, stop => stop());
    expect(track.type).toBe(types[0]);
  });
}

test("meter reacts to sound and closes on cancel", async () => {
  microphone();
  let tick!: () => void;
  replace(globalThis, "setInterval", (callback: () => void) => { tick = callback; });
  let volume = 0;
  let closed = false;
  replace(globalThis, "AudioContext", class {
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 512, getFloatTimeDomainData(samples: Float32Array) { samples.fill(volume); } }; }
    async close() { closed = true; }
  });
  const controller = new AbortController();
  const levels: number[] = [];
  const capture = startRecording(controller.signal, now, level => { levels.push(level); volume = .1; });
  await Promise.resolve();
  tick();
  tick();
  controller.abort();
  await expect(capture).rejects.toThrow();
  expect(levels[0]).toBe(0);
  expect(levels[1]).toBeGreaterThan(0);
  expect(closed).toBe(true);
});

test("plain access refusal explains how to get back to the board", async () => {
  requests([new Response("forbidden", { status: 403 })]);
  await expect(transcribe("same", sound, new AbortController().signal, now)).rejects.toThrow("owner");
});
