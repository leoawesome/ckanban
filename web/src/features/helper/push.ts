// Phone notifications on this device (Web Push, src/helper/push.ts): what this browser supports, turning it on/off,
// and the heartbeat that tells the daemon when the board is on screen here (no push while you look at it).
import type { MouseEvent } from "react";
import { ALERT_OPENS } from "../../lib/alertOpens";
import { api, type DroppedPushDevice, type PushDevice } from "../../lib/api";
import { openFromNotification } from "../chat/msgNav";
import { hashMoved } from "./helper";
import { afterBackSteps, keptLayers, layersOf } from "../../app/backEntry";
import { parseHash } from "../../app/hash";
import { PHONE_QUERY } from "../../hooks/usePhone";

/** ok: can turn on; insecure: not https/localhost; ios-browser: iPhone/iPad Safari tab (needs Home Screen first). */
export type PushSupport = "ok" | "insecure" | "ios-browser" | "unsupported";
export type PushStatus = PushSupport | "denied" | "off" | "on";

export const PUSH_HINT_KEY = "ckanban.pushHintDone";
/** Fired on window when this device turned notifications on or off. */
export const PUSH_CHANGED = "ckanban-push-changed";
const CHANGED = PUSH_CHANGED;
export { ALERT_OPENS };

export function isIOS(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function isStandalone(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

export function pushSupport(): PushSupport {
  if (!window.isSecureContext) return "insecure";
  if (isIOS() && !isStandalone()) return "ios-browser";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
  return "ok";
}

/** "iPhone · Safari (Home Screen)", "Android · Chrome", "Mac · Chrome". */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  const device = /iPad/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ? "iPad"
    : /iPhone|iPod/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Browser";
  const browser = /Edg\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Firefox|FxiOS/.test(ua) ? "Firefox"
    : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "";
  const where = isStandalone() ? (device === "iPhone" || device === "iPad" || device === "Android" ? " (Home Screen)" : " (app)") : "";
  return browser ? `${device} · ${browser}${where}` : device;
}

/** Safari's own window on a Mac: it asks and blocks in its Settings, not beside the address. */
export const macSafari = () => deviceLabel() === "Mac · Safari";

/** The daemon's device id for an endpoint (sha256, 12 hex), see deviceId in src/helper/webpush.ts. */
export async function deviceIdOf(endpoint: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

function keyBytes(b64url: string): Uint8Array {
  const s = atob(b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (pushSupport() !== "ok") return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

/** This device's state, and the daemon's device list (to tell whether it still knows this device). */
export async function pushState(): Promise<{ status: PushStatus; myId: string | null; devices: PushDevice[]; dropped: DroppedPushDevice[] }> {
  const support = pushSupport();
  const { devices, dropped = [] } = await api.push();
  if (support !== "ok") return { status: support, myId: null, devices, dropped };
  if (Notification.permission === "denied") return { status: "denied", myId: null, devices, dropped };
  const sub = await currentSubscription();
  const myId = sub ? await deviceIdOf(sub.endpoint) : null;
  const on = !!myId && Notification.permission === "granted" && devices.some((d) => d.id === myId);
  return { status: on ? "on" : "off", myId, devices, dropped };
}

/**
 * Subscribe this browser and register it. `fresh` drops the browser's current subscription first: the board dropped
 * it because its push service said it is gone, so its endpoint won't work again.
 */
async function register(reg: ServiceWorkerRegistration, o: { fresh?: boolean; replaces?: string } = {}): Promise<void> {
  const { publicKey } = await api.push();
  const options = { userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) as BufferSource };
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    // Subscribed with another key (e.g. the daemon's push.json was reset): start over.
    const key = sub.options.applicationServerKey;
    const same = key && new Uint8Array(key).join() === keyBytes(publicKey).join();
    if (o.fresh || !same) {
      await sub.unsubscribe();
      sub = null;
    }
  }
  sub ??= await reg.pushManager.subscribe(options);
  await api.pushSubscribe(sub.toJSON(), deviceLabel(), o.replaces);
  window.dispatchEvent(new Event(CHANGED));
}

/**
 * The board dropped this device (its push service said it is gone) but notifications are still allowed here: sign up
 * again quietly, without asking. A device the user turned off or removed is left alone.
 */
async function reconnect(): Promise<void> {
  if (pushSupport() !== "ok" || Notification.permission !== "granted") return;
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (!reg || !sub) return;
  const myId = await deviceIdOf(sub.endpoint);
  const { devices, dropped = [] } = await api.push();
  if (devices.some((d) => d.id === myId) || !dropped.some((d) => d.id === myId)) return;
  await register(reg, { fresh: true, replaces: myId });
}

/** Ask for permission (call straight from a tap), subscribe and register this device with the daemon. */
export async function turnOn(): Promise<PushStatus> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  // The board doesn't list this device (that's why the button shows): an old subscription may be one its push service
  // already gave up on, so start with a new one.
  const old = await reg.pushManager.getSubscription();
  await register(reg, { fresh: true, replaces: old ? await deviceIdOf(old.endpoint) : undefined });
  return "on";
}

export async function turnOff(): Promise<void> {
  const sub = await currentSubscription();
  if (sub) {
    await api.pushRemove({ endpoint: sub.endpoint });
    await sub.unsubscribe().catch(() => false);
  }
  window.dispatchEvent(new Event(CHANGED));
}

/** Opens the page a tapped notification points at, over the page the user is on. */
export function openAlert(hash: string): void {
  window.dispatchEvent(new CustomEvent<string>(ALERT_OPENS, { detail: hash }));
  // On a phone a form that closed for it first goes back over its own history entry.
  afterBackSteps(() => {
    // A message opens over the page the user is on (marked, so its Back returns there); other pages just open.
    const from = location.href;
    if (openFromNotification(history, hash, location.hash)) return hashMoved(from);
    // On a phone a ticket keeps the page under it too (the full-screen chat, the Inbox): Back returns there. Not with a
    // window over that page, one with words typed in it: the address closes the page as before, and the window asks.
    const kept = window.matchMedia(PHONE_QUERY).matches && parseHash(hash).ticket ? keptLayers(history.state) : [];
    if (!kept.length || kept.length < layersOf(history.state).length || location.hash === hash) {
      window.location.hash = hash;
      return;
    }
    const depth = (history.state as { ckDepth?: number } | null)?.ckDepth ?? 0;
    history.pushState({ ckDepth: depth + 1, ckLayers: kept }, "", hash);
    hashMoved(from);
  });
}

/** A link to a message's page: a plain click opens it as a tapped notification does, over the page the user is on. */
export function onAlertLink(e: MouseEvent<HTMLAnchorElement>): void {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  openAlert(e.currentTarget.hash);
}

/**
 * While this device gets notifications: tell the daemon every 15 s that the board is on screen, and at once when it
 * isn't (VISIBLE_MS in src/helper/push.ts). Also opens the ticket a tapped notification points at (sw.js).
 */
export function startPushClient(): () => void {
  if (pushSupport() !== "ok") return () => {};
  let endpoint: string | null = null;
  const beat = () => {
    if (!endpoint) return;
    const visible = document.visibilityState === "visible";
    if (visible) void api.pushVisible(endpoint, true).catch(() => {});
    // Leaving the page: a beacon still gets out while the page is being put away.
    else navigator.sendBeacon("/api/push/visible", new Blob([JSON.stringify({ endpoint, visible: false })], { type: "application/json" }));
  };
  const refresh = () => void currentSubscription().then((s) => {
    endpoint = s?.endpoint ?? null;
    beat();
  }).catch(() => {});
  const onMessage = (e: MessageEvent) => {
    if (e.data?.type !== "open" || typeof e.data.hash !== "string" || !e.data.hash) return;
    const hash: string = e.data.hash;
    openAlert(hash);
  };
  // Signing up again fires CHANGED, which refreshes the endpoint.
  void reconnect().catch(() => {}).finally(refresh);
  const timer = setInterval(() => { if (document.visibilityState === "visible") beat(); }, 15_000);
  document.addEventListener("visibilitychange", beat);
  window.addEventListener(CHANGED, refresh);
  navigator.serviceWorker.addEventListener("message", onMessage);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", beat);
    window.removeEventListener(CHANGED, refresh);
    navigator.serviceWorker.removeEventListener("message", onMessage);
  };
}
