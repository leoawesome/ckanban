import { useEffect, useSyncExternalStore } from "react";
import { toast } from "../../components/toast";
import { api, onReconnect, subscribe } from "../../lib/api";
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";

// One copy for the whole page (the header pill and the phone More sheet share it): loaded when the first user
// mounts and on reconnect, then kept fresh by `claude-accounts.updated` events.
let state: ClaudeAccountsState | null = null;
const listeners = new Set<() => void>();
let read: "loading" | "ready" | "failed" | "retrying" = "loading";
let generation = 0;
let users = 0;
let stop: (() => void) | null = null;

function publish(next: typeof read) {
  read = next;
  for (const l of listeners) l();
}

export function setAccounts(s: ClaudeAccountsState) {
  // A pushed update or an action result supersedes any outstanding list read.
  generation++;
  state = s;
  publish("ready");
}

export function retryAccounts() {
  if (read === "failed") reloadAccounts();
}

/** Ask for the list again; check: each added account's sign-in is checked now (after a sign-in). */
export function reloadAccounts(check = false) {
  const request = ++generation;
  publish(read === "failed" || read === "retrying" ? "retrying" : "loading");
  api.claudeAccounts(check).then(
    (next) => { if (request === generation) setAccounts(next); },
    () => { if (request === generation) publish("failed"); },
  );
}

function start() {
  reloadAccounts();
  const offReconnect = onReconnect(() => reloadAccounts());
  const off = subscribe((e) => {
    if (e.type === "claude-accounts.updated") setAccounts(e.state);
    // The board switched accounts by itself: "A ran out. New runs use B until A resets at 22:00."
    if (e.type === "claude-accounts.switched") { toast(e.text); reloadAccounts(); }
  });
  stop = () => { off(); offReconnect(); };
}

function listen(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Read feedback for views already subscribed to the list. */
export function useAccountsRead() {
  return useSyncExternalStore(listen, () => read);
}

/** The Claude accounts list (null until loaded). */
export function useClaudeAccounts(): ClaudeAccountsState | null {
  useEffect(() => {
    if (users++ === 0) start();
    return () => {
      if (--users === 0) { stop?.(); stop = null; }
    };
  }, []);
  return useSyncExternalStore(listen, () => state);
}

// The sign-in sheet for an added account lives with the sign-in strip (always on the page), so closing the usage
// panel or the More sheet that asked for it doesn't take it away.
let signIn: { id: string; name: string } | null = null;
const signInListeners = new Set<() => void>();

export function requestSignIn(a: { id: string; name: string } | null) {
  signIn = a;
  for (const l of signInListeners) l();
}

/** The added account waiting for its sign-in sheet, if any. */
export function useSignInRequest(): { id: string; name: string } | null {
  return useSyncExternalStore(
    (l) => { signInListeners.add(l); return () => signInListeners.delete(l); },
    () => signIn,
  );
}
