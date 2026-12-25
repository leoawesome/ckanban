// The page of someone a ticket was shared with (web/share.html, /t/<share id>) reuses the board's parts, but the second
// web address answers only a short list of routes (contracts/api.md "Sharing a ticket"). The few addresses every part
// needs (live events, "is the board there", uploads) are swapped here, so no part has to know where it runs.

const SHARE_PATH = /^\/t\/([A-Za-z0-9]{1,40})\/?$/;

/** The share id in a page path, or null on the board. */
export const sidOf = (pathname: string): string | null => SHARE_PATH.exec(pathname)?.[1] ?? null;

/** The share this page shows; null on the board (its page never has such a path). */
export const shareSid = (): string | null => (typeof location === "undefined" ? null : sidOf(location.pathname ?? ""));

export const shareApi = (sid: string) => `/api/share/${sid}`;

export const eventsPath = () => {
  const sid = shareSid();
  return sid ? `${shareApi(sid)}/events` : "/api/events";
};

/** A small answer that says the board is there. */
export const therePath = () => {
  const sid = shareSid();
  return sid ? `${shareApi(sid)}/me` : "/api/restart";
};

export const uploadPath = () => {
  const sid = shareSid();
  return sid ? `${shareApi(sid)}/attachments` : "/api/attachments";
};

type Source = {
  onmessage: ((m: { data: string }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onopen: ((e: unknown) => void) | null;
  readonly readyState: number;
  close(): void;
};
let now: { reopen(): void; stop(): void } | null = null;
let over = false;

/** The shared page's event stream: it can be opened anew for a new pass, and stays shut once the share has ended. */
export function shareSource(): Source {
  let inner: EventSource | null = null;
  const s: Source = { onmessage: null, onerror: null, onopen: null, get readyState() { return over ? 0 : inner?.readyState ?? 2; }, close: () => { inner?.close(); inner = null; } };
  const open = () => {
    s.close();
    if (over) return;
    const es = inner = new EventSource(eventsPath());
    es.onmessage = (m) => s.onmessage?.(m);
    es.onerror = (e) => s.onerror?.(e);
    es.onopen = (e) => s.onopen?.(e);
  };
  open();
  now = { reopen: open, stop: () => { over = true; s.close(); } };
  return s;
}
export const reopenShareEvents = () => now?.reopen();
/** The share is over for this person: nothing asks again. */
export const endShareEvents = () => { over = true; now?.stop(); };
