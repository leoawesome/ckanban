import { browserStore, loadSaved, save } from "../../lib/drafts";
import { makeWav, microphoneError, startRecording, unavailable } from "./recording";

type Setup = { state: "unsupported" | "missing" | "downloading" | "checking" | "failed" | "ready";
  bytes: number; total: number; error?: string };
type Result = { state: "waiting" | "working" | "done" | "failed"; text?: string; error?: string };
type View = { kind: "idle" | "busy" | "offer" | "progress" | "notice" | "permission" | "recording" | "working" | "retry";
  message: string; detail?: string; retry?: () => void };
const idle: View = { kind: "idle", message: "" };
const pause = () => new Promise(resolve => setTimeout(resolve, 1000));
const mb = (bytes: number) => Math.round(bytes / 1_000_000);
const disconnected = "Can’t reach your Mac. Check the connection and try again.";
class SpeechError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

async function request<T>(path: string, signal: AbortSignal, method = "GET", body?: Blob): Promise<T> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort);
  const timer = setTimeout(abort, body ? 120000 : 15000);
  try {
    const response = await fetch("/api/speech" + path, {
      method, body, headers: { "x-ckanban-source": "ui" }, cache: "no-store", signal: controller.signal,
    });
    if (response.status === 403)
      throw new SpeechError("Speech is only available to the board owner. Open your own board and try again.");
    const data = await response.json();
    if (!response.ok) throw new SpeechError(data.error || disconnected, response.status >= 500 ? "temporary" : data.code);
    if (!data.state) throw new SpeechError(disconnected);
    return data;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export async function transcribe(id: string, wav: Blob, signal: AbortSignal, wait = pause) {
  let upload = true;
  let resent = false;
  let lastReply = Date.now();
  for (;;) {
    let result: Result;
    try {
      result = await request<Result>("/text/" + id, signal, upload ? "PUT" : "GET", upload ? wav : undefined);
    } catch (error) {
      if (!upload && !resent && error instanceof SpeechError && error.code === "gone") {
        resent = upload = true;
        continue;
      }
      if (!upload && !signal.aborted && Date.now() - lastReply < 30000 &&
          (!(error instanceof SpeechError) || error.code === "temporary")) {
        await wait();
        continue;
      }
      throw error;
    }
    if (result.state === "done" && typeof result.text === "string") return result.text.trim();
    if (result.state !== "working" && result.state !== "waiting")
      throw new SpeechError(result.error || "Couldn’t turn the recording into text. Try again.");
    lastReply = Date.now();
    upload = false;
    await wait();
  }
}

export function appendWords(before: string, words: string) {
  return before + (before && words && !/\s$/.test(before) ? " " : "") + words;
}

// A closed box can hold a ticket suggestion, mentions, a quick chat recipient or plain text.
export function saveWords(key: string, words: string, face?: string) {
  const store = browserStore();
  const draft = loadSaved<string | { typed: string } | { suggestion: string }>(store, key) ?? "";
  if (typeof draft === "string") {
    const typed = appendWords(draft, words);
    save(store, key, face ? { typed, face: draft ? "" : face } : typed);
  } else if ("typed" in draft) save(store, key, { ...draft, typed: appendWords(draft.typed, words) });
  else save(store, key, { suggestion: appendWords(draft.suggestion, words), edited: true });
}

// Only unfinished conversions survive a box closing. Reopening the same chat reattaches its controls.
const pending = new Map<string, Speech>();
export class Speech {
  static forDraft(key: string, face?: string) { return pending.get(key) ?? new Speech(key, face); }
  private constructor(private key: string, private face?: string) {}
  private view = idle;
  private listeners = new Set<() => void>();
  private controller = new AbortController();
  private id?: string;
  private ready = false;
  private held?: Blob;
  level?: (volume: number) => void;
  receive?: (words: string) => void;
  stop?: () => void;
  snapshot = () => this.view;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  private show(view: View) {
    this.view = view;
    this.listeners.forEach(notify => notify());
  }
  leave = () => {
    this.receive = undefined;
    if (!this.id) this.cancel();
  };
  cancel = () => {
    this.controller.abort();
    this.controller = new AbortController();
    if (this.id) {
      void fetch("/api/speech/text/" + this.id, { method: "DELETE", headers: { "x-ckanban-source": "ui" } }).catch(() => {});
      pending.delete(this.key);
      this.id = undefined;
    }
    this.stop = undefined;
    this.held = undefined;
    this.show(idle);
  };
  tap = () => {
    const why = unavailable();
    if (why) return this.show({ kind: "notice", message: why });
    if (this.ready) void this.record();
    else void this.setup(false);
  };
  private async setup(download: boolean) {
    const { signal } = this.controller;
    this.show({ kind: "busy", message: download ? "Starting download…" : "Checking your Mac…" });
    let first = true;
    try {
      for (;;) {
        const post = first && download;
        const info = await request<Setup>(post ? "/download" : "", signal, post ? "POST" : "GET");
        if (signal.aborted) return;
        switch (info.state) {
          case "ready":
            this.ready = true;
            if (this.held && this.id) {
              const wav = this.held;
              this.held = undefined;
              return void this.convert(wav, this.id, signal);
            }
            if (first && !download) return void this.record();
            return this.show({ kind: "notice", message: "Ready. Tap the microphone to speak." });
          case "unsupported":
            return this.show({ kind: "notice", message: info.error || "Speaking messages needs a Mac." });
          case "missing":
            return this.show({ kind: "offer", message: "Speak your messages",
              detail: `Your Mac turns your voice into text. It needs one free download (${mb(info.total)} MB), and your voice stays on your own devices.` });
          case "failed":
            return this.show({ kind: "retry", message: info.error || "Download stopped.", retry: () => this.setup(true) });
          case "checking":
            this.show({ kind: "progress", message: "Checking the download…" });
            break;
          case "downloading":
            this.show({ kind: "progress", message: "Downloading",
              detail: `${Math.floor(100 * info.bytes / info.total)}% · ${mb(info.bytes)} of ${mb(info.total)} MB. You can keep typing.` });
            break;
          default: throw new SpeechError(disconnected);
        }
        first = false;
        await pause();
      }
    } catch (error) {
      if (!signal.aborted) this.show({ kind: "retry", message: error instanceof SpeechError ? error.message : disconnected,
        retry: () => this.setup(download) });
    }
  }
  download = () => this.setup(true);
  private async record() {
    const { signal } = this.controller;
    this.show({ kind: "permission", message: "Waiting for microphone permission…" });
    try {
      const audio = await startRecording(signal, stop => {
        this.stop = stop;
        this.show({ kind: "recording", message: "Listening. Stops after five minutes." });
      }, volume => this.level?.(volume));
      if (signal.aborted) return;
      this.stop = undefined;
      this.id = crypto.randomUUID();
      pending.set(this.key, this);
      void this.convert(audio, this.id, signal);
    } catch (error) {
      if (!signal.aborted) this.show({ kind: "notice", message: microphoneError(error, navigator.userAgent) });
    }
  }
  private async convert(audio: Blob, id: string, signal: AbortSignal) {
    this.show({ kind: "working", message: "Turning it into text…" });
    let wav: Blob | undefined;
    try {
      wav = audio.type === "audio/wav" ? audio : await makeWav(audio);
      const words = await transcribe(id, wav, signal);
      if (signal.aborted) return;
      pending.delete(this.key);
      this.id = undefined;
      if (!words) return this.show({ kind: "notice", message: "No speech heard. Tap the microphone to try again." });
      this.show({ ...idle, message: "Text added to your message." });
      if (this.receive) this.receive(words);
      else saveWords(this.key, words, this.face);
    } catch (error) {
      if (signal.aborted) return;
      if (wav && error instanceof SpeechError && error.code === "notReady") {
        this.ready = false;
        this.held = wav;
        return this.show({ kind: "offer", message: "Download speech on your Mac first",
          detail: "Your recording will be turned into text after the download. Stay on this page." });
      }
      const message = error instanceof SpeechError ? error.message : wav ? disconnected : "Couldn’t read the recording. Try again.";
      this.show({ kind: "retry", message, retry: () => this.convert(wav ?? audio, id, signal) });
    }
  }
}
