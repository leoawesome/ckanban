// The AIs a ticket can run on (GET /api/providers: Claude, Codex), whether each is installed and signed in, its models
// and which board features it has. Asked once per page and kept (the server keeps its own answer for 5 minutes and
// probes in the background); a failed ask leaves Claude alone, with every feature.
import { shareSid } from "../lib/shareMode";
import { useEffect, useState } from "react";
import { api, subscribe } from "../lib/api";
import type { ProviderCapabilities, ProviderInfo } from "../lib/api/types/providers";
import { PROVIDERS, setClaudeModels, type ProviderId } from "../lib/models";

/** Every board feature on: Claude's, and the fallback while the list loads or when it can't be read. */
export const ALL_CAPABILITIES: ProviderCapabilities = {
  contextPanel: true, rewind: true, branch: true, terminal: true, connections: true, usageMeter: true, artifacts: true, slashCommands: true, contextTotal: true, aside: true, browser: true, steer: true,
};

let kept: ProviderInfo[] | null = null;
let keptAt = 0;
/** The list is empty because the ask failed: nobody knows what is installed. */
let failed = false;
let asking: Promise<void> | null = null;
/** Something changed while an ask was on its way: ask once more after it. */
let again = false;
const listeners = new Set<() => void>();
let offEvent: (() => void) | null = null;

function keep(list: ProviderInfo[]): void {
  kept = list;
  failed = false;
  keptAt = Date.now();
  setClaudeModels(list.find((p) => p.id === "claude")?.models);
}
/** Ask again after this long, at the next screen that needs the list (sign-in may have changed). */
const KEEP_MS = 5 * 60_000;

function load(): void {
  if (shareSid() || asking || (kept && Date.now() - keptAt < KEEP_MS)) return;
  asking = api.providers().then(
    (list) => keep(Array.isArray(list) ? list : []),
    () => {
      if (!kept) [kept, failed] = [[], true];
      keptAt = Date.now();
    },
  ).finally(() => {
    asking = null;
    if (again) reloadProviders();
    listeners.forEach((l) => l());
  });
}

/** Ask the server again now (the usage Refresh buttons); screens showing the list update when it answers. */
export function reloadProviders(): void {
  again = !!asking;
  keptAt = 0;
  load();
}

/** How long after a look at the usage the list is asked again: `grok usage` can take 7 to 13 seconds. */
const USAGE_AGAIN_MS = 20_000;

/** A screen that shows plan usage is open (the usage popover, Settings): the server polls the meters that only poll
 *  while wanted, and the list is asked again once their answer can be in. */
export function useWantUsage(): void {
  useEffect(() => {
    let live = true;
    api.providersForUsage().then((list) => { if (live && Array.isArray(list)) setProviders(list); }, () => {});
    const again = setTimeout(reloadProviders, USAGE_AGAIN_MS);
    return () => { live = false; clearTimeout(again); };
  }, []);
}

/** For tests and the screenshot setup: replace the kept list. */
export function setProviders(list: ProviderInfo[] | null): void {
  if (list) keep(list);
  else {
    kept = null;
    failed = false;
    keptAt = 0;
  }
  listeners.forEach((l) => l());
}

/** The AIs as the server last said (null until the first answer). */
export function useProviders(): ProviderInfo[] | null {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    listeners.add(f);
    load();
    // One ear for all of them: an AI was removed or added, here or on another device.
    offEvent ??= subscribe((e) => { if (e.type === "ais.updated") reloadProviders(); });
    return () => {
      listeners.delete(f);
      if (!listeners.size) { offEvent?.(); offEvent = null; }
    };
  }, []);
  return kept;
}

/** Why `list` (from `useProviders`) can't say yet whether an AI is installed: its first answer is still to come, or the
 *  ask failed. null: it can. */
export const noListYet = (list: ProviderInfo[] | null): "checking" | "failed" | null => !list ? "checking" : failed && !list.length ? "failed" : null;

/** One AI's entry, or null when the server didn't list it (yet). */
export const providerInfo = (list: ProviderInfo[] | null, id: ProviderId): ProviderInfo | null => list?.find((p) => p.id === id) ?? null;

/** Whether the user removed this AI ("Your AIs"). False while the list isn't here. */
export const aiRemoved = (list: ProviderInfo[] | null, id: ProviderId): boolean => !!providerInfo(list, id)?.removed;

/** The AIs to offer: every one the user didn't remove. */
export const offeredAis = (list: ProviderInfo[] | null): ProviderId[] => PROVIDERS.filter((id) => !aiRemoved(list, id));

/** Can work on this Mac as far as the list says (`signedIn` null: the AI can't tell before a run). */
const usable = (p: ProviderInfo): boolean => p.installed && p.signedIn !== false && !p.removed;

/** Another AI than Claude can work here. */
export const otherAiReady = (list: ProviderInfo[] | null): boolean => !!list?.some((p) => p.id !== "claude" && usable(p));

/** The AI nobody picked: Claude, or where Claude isn't set up, the first AI that is (the server does the same). */
export function unpickedAi(list: ProviderInfo[] | null): ProviderId {
  const claude = providerInfo(list, "claude");
  return claude && !usable(claude) ? list!.find((p) => p.id !== "claude" && usable(p))?.id ?? "claude" : "claude";
}

/** The AI a ticket runs on: the AI of its chat once there is one, else its own pick, else the board's default, else the
 *  one for a board that picked none (`unpickedAi`). A pick from before its AI was removed counts as none, as on the
 *  server. */
export function ticketProvider(
  t: { provider?: ProviderId | null; conversationProvider?: ProviderId | null } | null | undefined,
  board?: { provider?: ProviderId | null } | null,
): ProviderId {
  const inUse = (id?: ProviderId | null) => (id && !aiRemoved(kept, id) ? id : null);
  return t?.conversationProvider || inUse(t?.provider) || inUse(board?.provider) || unpickedAi(kept);
}

/** A ticket's AI and the board features it has. Claude: every feature, also before the list loads. */
export function useProvider(
  t: { provider?: ProviderId | null; conversationProvider?: ProviderId | null } | null | undefined,
  board?: { provider?: ProviderId | null } | null,
): { id: ProviderId; info: ProviderInfo | null; capabilities: ProviderCapabilities } {
  const list = useProviders();
  const id = ticketProvider(t, board);
  const info = providerInfo(list, id);
  const capabilities = id === "claude" ? { ...ALL_CAPABILITIES, ...(info?.capabilities ?? {}) } : info?.capabilities ?? NO_CAPABILITIES;
  return { id, info, capabilities };
}

/** A non-Claude AI before its entry is known: no Claude-only feature shows. */
const NO_CAPABILITIES: ProviderCapabilities = {
  contextPanel: false, rewind: false, branch: false, terminal: false, connections: false, usageMeter: false, artifacts: false, slashCommands: false, contextTotal: false, aside: false, browser: false, steer: false,
};
