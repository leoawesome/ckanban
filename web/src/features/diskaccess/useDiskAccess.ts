import { useEffect, useState } from "react";
import { api, onReconnect, subscribe } from "../../lib/api";
import type { DiskAccess } from "../../lib/api/types/diskAccess";

/** What the AI teammates get with it: both places say it. */
export const READS_ALL = (where: string) => `Your AI teammates can then read every file on ${where}, including Mail and Messages.`;

/** Full Disk Access as the server knows it: read on open, on reconnect and when the page gets the focus, then kept by `disk-access.updated`. */
export function useDiskAccess() {
  const [access, setAccess] = useState<DiskAccess | null>(null);
  useEffect(() => {
    const load = () => void api.diskAccess().then(setAccess).catch(() => {});
    load();
    const offReconnect = onReconnect(load);
    const off = subscribe((e) => {
      if (e.type === "disk-access.updated") setAccess((a) => a && { ...a, ...e.access });
    });
    // Back from Mac settings, however long that took.
    window.addEventListener("focus", load);
    return () => { off(); offReconnect(); window.removeEventListener("focus", load); };
  }, []);
  return { access, setAccess };
}

/** Opens Mac settings and Finder on the board's Mac; `opened` once both are there. */
export function useOpenSettings() {
  const [opening, setOpening] = useState(false);
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = async () => {
    setOpening(true);
    setError(null);
    try {
      await api.openDiskAccess();
      setOpened(true);
    } catch (e) {
      setError(`Couldn't open Mac settings: ${(e as Error).message || "the board didn't answer."}`);
    } finally {
      setOpening(false);
    }
  };
  return { opening, opened, error, open };
}
