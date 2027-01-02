// ckanban service worker: makes the board installable, keeps the app shell (HTML, JS, CSS, icons) for a quick
// start, and shows "needs you" notifications sent by the daemon (src/server/push.ts). Never caches /api/ (board
// data, events, sockets): those always go to the daemon.
const CACHE = "ckanban-shell-v4";
/** The most files kept, over all builds. */
const KEEP = 40;

// Shared from another app (Android's Share, "share_target" in manifest.webmanifest): the files, link and text wait in
// a cache of their own until the page saves their links (web/src/features/board/shareIn.ts, which has the same names and
// limits). A form from a web page is dropped; anything else is still outside content, so this only keeps what it gets and
// opens the board: nothing is sent to the daemon, the page offers destinations and the user decides.
const SHARE_PATH = "/share-target";
const SHARES = "ckanban-share";
const SHARE_MS = 60 * 60 * 1000;
const SHARE_PICTURES = 5;
const SHARE_BYTES = 25 * 1024 * 1024;
const SHARE_TEXT = 20000;
// Cache Storage has no paged keys. Index only the waiting ids, so a failed upload never
// has to be evicted to make room for a later share. Older workers kept at most five.
function shareIndex() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(SHARES, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("waiting");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
}

async function indexShare(id, remove = false) {
  if (!self.indexedDB) return;
  const db = await shareIndex();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction("waiting", "readwrite");
      const store = tx.objectStore("waiting");
      if (remove) store.delete(id);
      else store.put(true, id);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

async function sweepShares() {
  if (!(await caches.has(SHARES))) return;
  const c = await caches.open(SHARES);
  const until = String(Date.now() - SHARE_MS + 1);
  let after;
  do {
    let ids;
    if (self.indexedDB) {
      const db = await shareIndex();
      const range = after ? IDBKeyRange.bound(after, until, true) : IDBKeyRange.upperBound(until);
      const read = db.transaction("waiting").objectStore("waiting").getAllKeys(range, 16);
      db.close();
      ids = await new Promise((resolve, reject) => {
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
    } else {
      ids = (await c.keys()).map(r => new URL(r.url).pathname.slice(SHARE_PATH.length + 1))
        .filter(id => !id.includes("/") && id < until);
    }
    for (const id of ids) {
      const key = SHARE_PATH + "/" + id;
      const clean = async lock => {
        if (!lock || await c.match(key + "/picked")) return;
        await c.delete(key);
        for (let i = 0; i < SHARE_PICTURES; i++) await c.delete(key + "/" + i);
        await indexShare(id, true);
      };
      if (self.navigator?.locks) await self.navigator.locks.request("share:" + id, { ifAvailable: true }, clean);
      else await clean(true);
    }
    after = self.indexedDB && ids.length === 16 ? ids[15] : null;
  } while (after);
}

/**
 * A web page sent this form, not Android's Share: dropped unread. Chrome on Android moves the board's address into the
 * installed app, so the page's own check for the app isn't enough. A page can hide that it is behind the form (a popup, a
 * sealed frame). Reject WebKit, Gecko and older numeric Firefox form boundaries.
 * Android WebAPK uses net::GenerateMimeMultipartBoundary (----MultipartBoundary--...).
 */
const fromPage = (e) => !!e.clientId || !!e.request.referrer
  || !/^multipart\/form-data; *boundary=(?!["\x27]?-*(?:WebKitFormBoundary|geckoformboundary|\d))/i.test(e.request.headers.get("content-type") || "");

async function keepShare(request) {
  try {
    const form = await request.formData();
    // One letter over the limit tells the page that the rest was cut off.
    const words = (name) => {
      const v = form.get(name);
      return typeof v === "string" ? v.slice(0, SHARE_TEXT + 1) : "";
    };
    const sent = form.getAll("pictures").filter((f) => typeof f !== "string" && (f.size || f.name));

    const id = `${Date.now()}-${crypto.randomUUID()}`;
    const c = await caches.open(SHARES);
    const files = [];
    for (const [i, f] of sent.slice(0, SHARE_PICTURES).entries()) {
      const kept = f.size > 0 && f.size <= SHARE_BYTES;
      // Never under the type it came with: nothing here can be opened as a page.
      if (kept) await c.put(`${SHARE_PATH}/${id}/${i}`, new Response(f, { headers: { "content-type": "application/octet-stream" } }));
      files.push({ name: String(f.name || "").slice(0, 200), type: f.type, size: f.size, kept });
    }
    // Last, so a share the page can see is complete.
    await c.put(`${SHARE_PATH}/${id}`, Response.json({ title: words("title"), text: words("text"), url: words("url"), files, extra: sent.slice(SHARE_PICTURES).map(f => f.name.slice(0, 200)) }));
    await indexShare(id);
    return Response.redirect(`/?share=${id}`, 303);
  } catch {
    return Response.redirect("/?share=lost", 303); // the page says it didn't arrive
  }
}

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(["/", "/manifest.webmanifest", "/icon-192.png"])).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== SHARES).map((k) => caches.delete(k)))).then(() => sweepShares()).catch(() => {}).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === "POST" && e.request.mode === "navigate" && url.origin === location.origin && url.pathname === SHARE_PATH) {
    if (!fromPage(e)) e.waitUntil?.(sweepShares().catch(() => {}));
    e.respondWith(fromPage(e) ? Promise.resolve(Response.redirect("/?share=lost", 303)) : keepShare(e.request));
    return;
  }
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  if (url.pathname.startsWith("/assets/")) {
    e.respondWith(buildFile(e));
    return;
  }
  // The page itself: network first, so a rebuilt UI shows at once; the cached copy only covers a daemon that is briefly down.
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then(async (c) => {
          await c.put(e.request.mode === "navigate" ? "/" : e.request, copy);
          await sweepFiles(c);
        });
      }
      return res;
    }).catch(() => caches.open(CACHE).then((c) => c.match(e.request.mode === "navigate" ? "/" : e.request)).then((hit) => hit ?? Response.error())),
  );
});

/** Keeps the newest KEEP entries, and always the page itself. */
async function sweepFiles(c) {
  const keys = await c.keys();
  const old = keys.filter((k) => new URL(k.url).pathname !== "/");
  await Promise.all(old.slice(0, Math.max(0, keys.length - KEEP)).map((k) => c.delete(k)));
}

/** A file of the build: its name is unique to its content, so the stored copy is always right and the network isn't asked. */
async function buildFile(e) {
  // A browser that can't store (full, private window) still gets its files from the board.
  const c = await caches.open(CACHE).catch(() => null);
  const hit = c && await c.match(e.request).catch(() => null);
  if (hit) {
    e.waitUntil(keepLonger(c, e.request, hit.clone()).catch(() => {}));
    return hit;
  }
  const res = await fetch(e.request);
  // Never a web page (a sign-in page, an older board's answer for a missing file): it would stay under this name for good.
  if (c && res.ok && !/^text\/html/i.test(res.headers.get("content-type") || "")) {
    e.waitUntil(c.put(e.request, res.clone()).then(() => sweepFiles(c)).catch(() => {}));
  }
  return res;
}

/** A used file among the oldest is stored again as the newest, so sweepFiles doesn't throw out one in use. */
async function keepLonger(c, request, copy) {
  const keys = await c.keys();
  const at = keys.findIndex((k) => k.url === request.url);
  if (at < 0 || at >= keys.length - KEEP / 2) return;
  await c.delete(request); // Safari leaves a file that is only stored again at its old place
  await c.put(request, copy);
}

// The app icon's "needs you" number while no board page is open (the page keeps it right while open, appBadge.ts).
// Only when the push carries one: today's daemon doesn't send a count, so the icon keeps the page's last number.
function badgeFrom(data) {
  const n = data && data.badge;
  if (typeof n !== "number" || !(n >= 0) || !self.navigator || !self.navigator.setAppBadge) return Promise.resolve();
  try {
    const nav = self.navigator;
    const p = n > 0 ? nav.setAppBadge(Math.floor(n)) : nav.clearAppBadge ? nav.clearAppBadge() : nav.setAppBadge(0);
    return Promise.resolve(p).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

// A "needs you" message from the daemon: {title, body, url, tag, messageId, badge?}. Always show one (iOS drops
// silent pushes).
// `badge` is Android's small icon: only its shape is drawn, so it is the logo on a clear ground.
self.addEventListener("push", (e) => {
  let data = {};
  try {
    data = e.data ? e.data.json() : {};
  } catch {
    data = { body: e.data ? e.data.text() : "" };
  }
  const send = data.send && typeof data.send === "object" ? data.send : null;
  // A person's message on a shared ticket: its Send passes it on to the ticket's teammate.
  const share = !send && data.share && typeof data.share === "object" ? data.share : null;
  e.waitUntil(badgeFrom(data).then(() => self.registration.showNotification(data.title || "ckanban", {
    body: data.body || "A ticket needs you",
    tag: data.tag || undefined,
    renotify: !!data.tag,
    icon: "/icon-192.png",
    badge: "/alert-icon.png",
    // Send only where the whole text shows above it: Android's opened alert. A Mac's cuts the text off, and an iPhone's has
    // no buttons. To change the text, tap the alert: it opens the ticket's card. Never two buttons: Chrome on Android
    // reports a press on the first as the second, so a press on an Edit beside it could send the message.
    ...((send || share || {}).buttons && /Android/.test(self.navigator ? self.navigator.userAgent : "") ? { actions: [{ action: "send", title: (share && share.send) || "Send" }] } : {}),
    data: { url: data.url || "/", messageId: data.messageId || null, ...(send ? { send } : {}), ...(share ? { share } : {}) },
  })));
});

async function post(path, body) {
  const res = await fetch(`/api/profiles/${path.map(encodeURIComponent).join("/")}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (res.ok) return { ok: true };
  const b = await res.json().catch(() => null);
  return { ok: false, why: (b && b.error) || "The board didn't answer. Open the ticket to see if it went out." };
}

// The user's answer to a message's card on the board. The version is the one the alert showed: a card that was changed,
// withdrawn or sent since then sends nothing, and the board says why.
async function answerCard(send, what) {
  try {
    return await post([send.board, "tickets", send.ticketId, "send-cards", send.id, what], what === "send" ? { version: send.version, via: "alert" } : {});
  } catch {
    return { ok: false, why: "The board can't be reached. Open the ticket to see if it went out." };
  }
}

// Send, or Undo right after it, tapped on an alert. The new alert takes the old one's place.
async function sendFromAlert(n, what) {
  const { send } = n.data;
  const show = (title, body, actions = []) => self.registration.showNotification(title, {
    body, tag: n.tag, icon: "/icon-192.png", badge: "/alert-icon.png", actions, silent: true, data: n.data,
  });
  const r = await answerCard(send, what);
  if (!r.ok) return show(`Message to ${send.to}`, r.why);
  if (what === "undo") return show(`Not sent to ${send.to}`, "The message waits in its ticket.");
  return show(`Sending to ${send.to}`, "Goes out in 10 seconds.", [{ action: "undo", title: "Undo" }]);
}

// The same for a person's message on a shared ticket: only the version the alert showed is passed on.
async function passOn(n, what) {
  const { share } = n.data;
  const at = [share.board, "tickets", share.ticketId, "share", "messages"];
  const show = (title, body, actions = []) => self.registration.showNotification(title, {
    body, tag: n.tag, icon: "/icon-192.png", badge: "/alert-icon.png", actions, silent: true, data: n.data,
  });
  const r = await (what === "undo" ? post([...at, share.id, "undo"], {}) : post([...at, "send"], { items: [{ id: share.id, version: share.version }], via: "alert" }))
    .catch(() => ({ ok: false, why: "The board can't be reached. Open the ticket to see if it went out." }));
  if (!r.ok) return show(n.title || "Shared ticket", r.why);
  if (what === "undo") return show("Not sent", "The message waits in its ticket.");
  return show("Sending", "Goes out in 10 seconds.", [{ action: "undo", title: "Undo" }]);
}

// Tap: the link's page (the message's page, or for an urgent alert about one ticket that ticket with "?read=<id>"),
// on this board's own address (the link may name another one, e.g. the Mac's localhost). A stored message whose link
// has no page falls back to the message's page.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  if (data.send && (e.action === "send" || e.action === "undo")) {
    e.waitUntil(sendFromAlert(e.notification, e.action));
    return;
  }
  if (data.share && (e.action === "send" || e.action === "undo")) {
    e.waitUntil(passOn(e.notification, e.action));
    return;
  }
  let hash = "";
  try {
    hash = new URL(data.url, location.origin).hash;
  } catch {}
  // A message's card: its ticket, with the text open to change after Edit.
  if (data.send) {
    const q = new URLSearchParams({ card: data.send.id, ...(e.action === "edit" ? { edit: "1" } : {}), ...(data.messageId ? { read: data.messageId } : {}) });
    hash = `#/${encodeURIComponent(data.send.board)}/${encodeURIComponent(data.send.ticketId)}?${q}`;
  } else if (data.messageId && !/^#\/~messages\/|\?read=/.test(hash)) hash = `#/~messages/${encodeURIComponent(data.messageId)}`;
  // ?from=notif: the app launched by this tap puts the board under the message, so Back lands there (App.tsx).
  const target = `${location.origin}/?from=notif${hash}`;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (list) => {
    const open = list.find((c) => new URL(c.url).origin === location.origin);
    if (open) {
      await open.focus();
      open.postMessage({ type: "open", hash });
      return;
    }
    await self.clients.openWindow(target);
  }));
});

// The browser renewed this device's push address: tell the daemon the new one.
self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil((async () => {
    const old = e.oldSubscription;
    const sub = e.newSubscription || (old && await self.registration.pushManager.subscribe(old.options));
    if (!sub) return;
    if (old) await fetch("/api/push/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: old.endpoint }) }).catch(() => {});
    await fetch("/api/push/subscribe", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subscription: sub.toJSON(), label: "Browser" }),
    }).catch(() => {});
  })());
});
