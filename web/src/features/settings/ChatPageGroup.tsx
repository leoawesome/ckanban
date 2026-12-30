import { useCallback, useEffect, useRef, useState } from "react";
import { FormError } from "../../components/formParts";
import { api, subscribe, type ChatPageState } from "../../lib/api";
import { Group, SwitchRow } from "./settingsParts";

/** Team, Defaults, All boards: the Chat page on or off. It saves at once. */
export function ChatPageGroup() {
  const [state, setState] = useState<ChatPageState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const read = useCallback(() => {
    const n = ++seq.current;
    api.chatPage().then((s) => { if (n === seq.current) setState(s); }, () => {});
  }, []);
  useEffect(() => {
    read();
    return subscribe((e) => { if (e.type === "chatpage.updated" && !e.bot) read(); });
  }, [read]);
  // An older server has no such page: then there is nothing to switch.
  if (typeof state?.on !== "boolean") return null;
  const save = async (on: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    seq.current++;
    try {
      setState(await api.setChatPage({ on }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Group title="Chat page">
      <SwitchRow label="Chat page" checked={state.on} disabled={busy} onChange={(on) => void save(on)}
        help="Talk to one main teammate about all boards. It gives the work to tickets and tells you there when one needs you." />
      <FormError>{error}</FormError>
    </Group>
  );
}
