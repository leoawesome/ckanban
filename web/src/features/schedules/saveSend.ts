import { useEffect, useRef } from "react";
import { toast } from "../../components/toast";

/**
 * Sends a form's save once at a time and says how it ended: a toast when it worked, and an error toast when it failed
 * after the window was closed (an open window shows the error itself: `failed`). `saved` hears whether the window is
 * still open, so an old save never closes another one.
 */
export function useSaveSend() {
  const open = useRef(true);
  const sending = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  return async (name: string, fn: () => Promise<unknown>, on: { start: () => void; failed: (message: string) => void; saved: (open: boolean) => void }) => {
    if (sending.current) return;
    sending.current = true;
    on.start();
    try {
      await fn();
    } catch (e: any) {
      sending.current = false;
      if (open.current) on.failed(e.message);
      else toast(`Couldn't save "${name}": ${e.message}`, { tone: "error", always: true });
      return;
    }
    toast(`Saved "${name}"`, { tone: "ok" });
    on.saved(open.current);
  };
}
