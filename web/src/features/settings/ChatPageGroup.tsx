import { useCallback, useEffect, useRef, useState } from "react";
import { FormError } from "../../components/formParts";
import { Select } from "../../components/Select";
import { api, subscribe, type ChatPageState, type Profile } from "../../lib/api";
import { Group, Row, SwitchRow } from "./settingsParts";

/** Team, Defaults, All boards: the Chat page (trial) on or off, and the board its chats live on. It saves at once. */
export function ChatPageGroup() {
  const [state, setState] = useState<ChatPageState | null>(null);
  const [boards, setBoards] = useState<Profile[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const read = useCallback(() => {
    const n = ++seq.current;
    api.chatPage().then((s) => { if (n === seq.current) setState(s); }, () => {});
  }, []);
  useEffect(() => {
    read();
    api.profiles().then((l) => setBoards(Array.isArray(l) ? l : []), () => {});
    return subscribe((e) => { if (e.type === "chatpage.updated" && !e.bot) read(); });
  }, [read]);
  // An older server has no such page: then there is nothing to switch.
  if (typeof state?.on !== "boolean") return null;
  const save = async (patch: { on?: boolean; home?: string }) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    seq.current++;
    try {
      setState(await api.setChatPage(patch));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Group title="Chat page (trial)">
      <SwitchRow label="Chat page (trial)" checked={state.on} disabled={busy} onChange={(on) => void save({ on })}
        help="Talk to one main teammate about all boards. It gives the work to tickets and tells you there when one needs you." />
      {state.on && (
        <Row label="The chats' home board" help="Jobs that fit no board become tickets there. Another board shows its own chats; pick this one again and these are back.">
          <Select ariaLabel="The chats' home board" value={state.home ?? ""} disabled={busy} onChange={(home) => { if (home !== state.home) void save({ home }); }}
            options={boards.length ? boards.map((b) => ({ value: b.slug, label: b.name })) : [{ value: state.home ?? "", label: state.homeName ?? "No board yet" }]} />
        </Row>
      )}
      <FormError>{error}</FormError>
    </Group>
  );
}
