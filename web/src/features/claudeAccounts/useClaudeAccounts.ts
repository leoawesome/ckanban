import { useEffect, useSyncExternalStore } from "react";
import { toast } from "../../components/toast";
import { api, onReconnect, subscribe } from "../../lib/api";
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";

// One copy for the whole page (the header pill and the phone More sheet share it): loaded when the first user
// mounts and on reconnect, then kept fresh by `claude-accounts.updated` events.
let state: ClaudeAccountsState | null = null;
const listeners = new Set<() => void>();
let users = 0;
let stop: (() => void) | null = null;

export function setAccounts(s: ClaudeAccountsState) {
  state = s;
  for (const l of listeners) l();
}

/** Ask for the list again; check: each added account's sign-in is checked now (after a sign-in). */
export function reloadAccounts(check = false) {
  api.claudeAccounts(check).then(setAccounts).catch(() => {});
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

/** The Claude accounts list (null until loaded). */
export function useClaudeAccounts(): ClaudeAccountsState | null {
  useEffect(() => {
    if (users++ === 0) start();
    return () => {
      if (--users === 0) { stop?.(); stop = null; }
    };
  }, []);
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => listeners.delete(l); },
    () => state,
  );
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
