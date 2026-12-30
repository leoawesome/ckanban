// Stand-ins for saved personal profiles. Never derive bots from the caller's
// roster or the real home directory. The migration itself is in huddle-roles.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, type StartOptions, startDaemon } from "./daemon";

export const defaultId = "a".repeat(32);

/** For a test that starts with the Chat page switched off: it is on in an empty data folder. In `before`. */
export function chatPageOff(home: string) {
  mkdirSync(join(home, "chat-page"), { recursive: true });
  writeFileSync(join(home, "chat-page/settings.json"), JSON.stringify({ on: false }));
}

export function startRoomDaemon(opts: StartOptions = {}) {
  return startDaemon({
    ...opts,
    before(dirs) {
      opts.before?.(dirs);
      const root = join(dirs.home, "bots-v1", "active");
      mkdirSync(join(root, "backup"), { recursive: true });
      mkdirSync(join(root, defaultId));
      const row = { name: "pip", aiOf: "claude", provider: "claude" };
      writeFileSync(
        join(root, "backup", "scope.json"),
        JSON.stringify({ rows: [row], settings: { coreAgent: "pip" }, overrides: {} }),
      );
      const profile = { name: "pip", label: "Pip", does: "", agent: { provider: "claude" } };
      writeFileSync(
        join(root, "index.json"),
        JSON.stringify({
          version: 1,
          revision: 1,
          enabled: true,
          upgraded: true,
          bots: [{ id: defaultId, profile, origin: "claude" }],
        }),
      );
    },
  });
}

export function fixtureBot(d: Daemon, name: string, agent?: Record<string, unknown> | null, label = name): string {
  const root = join(d.home, "bots-v1", "active");
  const file = join(root, "index.json");
  const index = JSON.parse(readFileSync(file, "utf8"));
  const old = index.bots.find((b: any) => b.profile.name === name);
  if (agent === undefined) return old.id;
  const id = old?.id ?? crypto.randomUUID().replaceAll("-", "");
  index.bots = index.bots.filter((b: any) => b.id !== id);
  if (agent) {
    mkdirSync(join(root, id), { recursive: true });
    index.bots.push({ id, profile: { name, label, does: "", agent } });
  }
  index.revision++;
  writeFileSync(file + ".tmp", JSON.stringify(index));
  renameSync(file + ".tmp", file);
  return id;
}

// A configured test board with one saved bot for each installed fake Agent.
export async function startAgentDaemon(opts: StartOptions = {}) {
  const d = await startRoomDaemon(opts);
  for (const provider of ["codex", "gemini", "grok"]) fixtureBot(d, provider, { provider });
  return d;
}
