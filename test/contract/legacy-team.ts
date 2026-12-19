// Contracts for the pre-ID workflow still apply during rollback. Use the real
// upgrade first, then its on-disk routing switch. No server test flags.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  const d = await startDaemon(options);
  try {
    await rollBackTeam(d);
    return d;
  } catch (e) {
    await d.stop();
    throw e;
  }
}
