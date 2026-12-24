/**
 * For tests only: uploads go out by XMLHttpRequest (api/upload.ts), which the page tests' stand-in `fetch` doesn't see.
 * This sends each one through whatever `globalThis.fetch` is at that moment. Call it once, after the page exists.
 */
export function uploadOnFetch() {
  class OnFetch {
    upload = {};
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    status = 0;
    statusText = "";
    responseText = "";
    private url = "";
    private init: RequestInit & { headers: Record<string, string> } = { headers: {} };
    private stop = new AbortController();
    open(method: string, url: string) { this.url = url; this.init.method = method; }
    setRequestHeader(name: string, value: string) { this.init.headers[name] = value; }
    abort() { this.stop.abort(); this.onabort?.(); }
    send(body: BodyInit) {
      fetch(this.url, { ...this.init, body, signal: this.stop.signal }).then(async (r) => {
        this.responseText = await r.text();
        this.status = r.status;
        this.statusText = r.statusText;
        this.onload?.();
      }).catch(() => { if (!this.stop.signal.aborted) this.onerror?.(); });
    }
  }
  (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = OnFetch;
  // The board tells how much has arrived over the live events; a page test without them hears nothing.
  (globalThis as { EventSource?: unknown }).EventSource ??= class { close() {} };
}
