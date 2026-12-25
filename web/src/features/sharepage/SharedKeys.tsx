import { useRef, useState } from "react";
import { FormError } from "../../components/formParts";
import type { KeyCard, KeysAsk } from "../../lib/api";
import { BoxDone } from "../connections/BoxDone";
import { KeyFields } from "../connections/KeysBox";
import { asSentence } from "../share/shareText";
import type { ShareClient } from "./api";
import { keyRefused, keysSaved, keyTaken, ownerDecides } from "./pageText";

/** Boxes the reader left to the owner, until the page is loaded again. */
const left = new Set<string>();

/**
 * The AI asked for keys: the reader can fill in the ones the owner's board doesn't have. A typed value lives only in this
 * component's state and goes out in one request: never in storage, a draft, the address or a log.
 */
export function SharedKeys({ uuid, ask, card, old, client, off, ai, owner }: {
  uuid: string;
  ask: KeysAsk;
  /** The box once somebody answered it. */
  card?: KeyCard;
  /** A newer box took its place. */
  old: boolean;
  /** Null in a task's chat, which is only for reading. */
  client: ShareClient | null;
  off: boolean;
  ai: string;
  owner: string;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string[] | null>(null);
  /** Names the board got since the box was read. */
  const [since, setSince] = useState<string[]>([]);
  const [, redraw] = useState(0);
  /** Saved from this page: the closed line takes the keyboard from the field. */
  const mine = useRef(false);

  if (card?.removed) {
    const gone = card.saved.filter((n) => !card.kept?.includes(n));
    return gone.length
      ? <BoxDone ok={false} verb="Removed" at={card.removed}>{gone.join(", ")} {gone.length === 1 ? "was" : "were"} saved on {owner}'s computer. {owner} has removed {gone.length === 1 ? "it" : "them"}.</BoxDone>
      : <BoxDone ok={false} verb="Changed">{card.saved.join(", ")} {card.saved.length === 1 ? "was" : "were"} saved on {owner}'s computer. {owner} has changed {card.saved.length === 1 ? "it" : "them"} since.</BoxDone>;
  }
  if (card && !card.saved.length) return <BoxDone ok={false} verb="Answered" at={card.at}>{owner} takes care of this. {ai} is carrying on.</BoxDone>;
  const done = card?.saved ?? saved;
  if (done) return <BoxDone ok focus={mine.current} verb="Saved" at={card?.at}>✓ {keysSaved(done, owner, ai)}</BoxDone>;

  const line = (text: string, key?: string) => <div key={key} className="shp-decides" role="note">{text}</div>;
  if (old) return line(`${ai} asked for a key here. The newer key box below replaces this one.`);
  if (!client || left.has(uuid)) return line(ownerDecides("keys", ai, owner));

  const taken = new Set([...(ask.taken ?? []), ...since]);
  const refused = new Set(ask.refused ?? []);
  const free = ask.keys.filter((k) => !taken.has(k.envName) && !refused.has(k.envName));
  const others = ask.keys.flatMap((k) => (taken.has(k.envName) ? keyTaken(k.envName, owner) : refused.has(k.envName) ? keyRefused(k.envName, ai, owner) : []));
  if (!free.length) return line(others.join(" "));

  const filled = free.filter((k) => values[k.envName]?.trim());
  const save = async () => {
    if (!filled.length || busy || off) return;
    setBusy(true);
    setError(null);
    mine.current = true;
    try {
      const got = await client.keys(uuid, Object.fromEntries(filled.map((k) => [k.envName, values[k.envName]])));
      setValues({});
      setSaved(got.saved);
    } catch (e: any) {
      mine.current = false;
      if (e?.code === "taken" && Array.isArray(e.body?.names)) {
        const names: string[] = e.body.names;
        setSince((s) => [...s, ...names]);
        setValues((v) => Object.fromEntries(Object.entries(v).filter(([name]) => !names.includes(name))));
        setError("Nothing is saved yet. Look at the keys that are left and save again.");
      } else {
        setError(asSentence(e instanceof Error ? e.message : String(e)));
      }
    } finally {
      setBusy(false);
    }
  };
  const one = free.length === 1;
  return (
    <form className="keys-box shp-keys" autoComplete="off" aria-busy={busy} onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="keys-title">🔒 {one ? "Key" : "Keys"} for this ticket</div>
      <div className="keys-sub">
        {one ? "Goes" : "They go"} straight to {owner}'s computer and {one ? "is" : "are"} saved there, for every ticket on this board. {ai} can use {one ? "it" : "them"}, and nobody can read {one ? "it" : "them"} back here.
        {ask.reason && <> For: {ask.reason}</>}
      </div>
      <KeyFields keys={free} values={values} disabled={busy || off} onChange={(name, value) => { setError(null); setValues((v) => ({ ...v, [name]: value })); }} />
      {others.map((t) => <p key={t} className="keys-sub">{t}</p>)}
      <FormError>{error}</FormError>
      <div className="keys-actions">
        <button type="submit" className="btn primary" disabled={busy || off || !filled.length}>{busy ? "Saving…" : one ? "Save key" : "Save keys"}</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={() => { setValues({}); left.add(uuid); redraw((n) => n + 1); }}>Leave it to {owner}</button>
      </div>
    </form>
  );
}
