import { useEffect } from "react";

// The page remounts and fetches fresh alerts on Back. Remember the control on its own
// history entry so repeated Back/Forward and different reminders stay independent.
export function rememberAlertControl(key: string) {
  history.replaceState({ ...history.state, ckAlertControl: key }, "");
}

export function useAlertReturn(ready: boolean) {
  useEffect(() => {
    const key = history.state?.ckAlertControl;
    if (!ready || typeof key !== "string") return;
    const page = document.querySelector(".messages-page");
    if (!page || (document.activeElement !== document.body && document.activeElement !== null)) return;
    const control = page.querySelector<HTMLElement>(`[data-alert-control="${CSS.escape(key)}"]`);
    // Opening a ticket may have settled the alert and removed its button.
    (control ?? page.querySelector<HTMLElement>(".msg-back"))?.focus();
  }, [ready]);
}
