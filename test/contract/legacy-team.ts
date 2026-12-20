// Contracts for the pre-ID workflow still apply during rollback. Old folders need the rollback
// switch before startup because normal setup no longer creates provider rows.
import { mkdirSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, until, type Daemon, type StartOptions } from "./daemon";

export async function rollBackTeam(d: Daemon) {
  const path = join(d.home, "bots-v1/active/index.json");
  await until(() => existsSync(path), 45_000, "published bot registry");
  const index = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path + ".new", JSON.stringify({ ...index, enabled: false, revision: index.revision + 1 }));
  renameSync(path + ".new", path);
}

export async function startLegacyDaemon(options?: StartOptions) {
  const d = await startDaemon({
    ...options,
    before(dirs) {
      options?.before?.(dirs);
      const active = join(dirs.home, "bots-v1/active");
      if (existsSync(join(dirs.home, "profiles")) && !existsSync(active)) {
        mkdirSync(active, { recursive: true });
        writeFileSync(join(active, "index.json"), JSON.stringify({ version: 1, revision: 1, enabled: false, upgraded: false, bots: [] }));
      }
    },
  });
  try {
    await rollBackTeam(d);
    return d;
  } catch (e) {
    await d.stop();
    throw e;
  }
}
