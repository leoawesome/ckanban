import type { ChatPageData } from "../chatpage/useChatPage";
import { createContext, useState, useEffect } from "react";
import { api, type QuickChat } from "../../lib/api";
import { req } from "../../lib/api/request";
import type { RunsOn } from "./runsOn";
export interface Access {
  agent: RunsOn;
  connections: string[];
  unavailable: string | null;
  localRoutineReason: string | null;
  outsideRoutineReason: string | null;
}
export type Profile = { name: string; label: string; does: string; agent: RunsOn };
export type Page = "soul" | "boardSoul";
export type Note = { revision: number; text: string };
/** The board a teammate's chat on the Chat page happens on. */
export type HomeBoard = { slug: string; name: string };
export type Home = {
  revision: number;
  profile: Profile;
  access: Access;
  snapshot: Record<Page, Note>;
  /** Null: none, or that board is gone. */
  homeBoard?: HomeBoard | null;
  activity: { idle: boolean; cursor: number };
  chat: (QuickChat & { homeRetry?: string }) | null;
};
export type Draft = { profile: string; teammate: string; title: string; body: string };
export const BotNavigation = createContext<{
  draft: (d: Draft) => void;
  schedules: (id: string) => void;
  connections: () => void;
  /** Opens a ticket, also one of another board. */
  ticket?: (id: string, board: string) => void;
  /** The teammate's chat on the Chat page, while that page is on. */
  chatPage?: ChatPageData;
  chat?: (bot: string) => void;
} | null>(null);
export function homePath(slug: string, id?: string) {
  return "/api/profiles/" + encodeURIComponent(slug) + "/bot-homes" + (id ? "/" + encodeURIComponent(id) : "");
}
export const post = <T>(path: string, body: unknown = {}) => req<T>("POST", path, body);
export function useAction() {
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return { run, error, busy };
}

// Access and source lists include only permitted ids. Resolve their display names when needed.
export function useConnectionNames(needed: boolean) {
  const [names, setNames] = useState(new Map<string, string>());
  useEffect(() => {
    if (!needed) return;
    let live = true;
    api
      .connections()
      .then((v) => {
        if (live) setNames(new Map(v.connections.map((c) => [c.id, c.name])));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [needed]);
  return names;
}
