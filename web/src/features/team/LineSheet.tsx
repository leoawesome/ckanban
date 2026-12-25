// "Add to memory", and the same window to edit a rule or a fact.
import { useState } from "react";
import { api, type MemoryLine, type MemoryPatch, type MemoryView } from "../../lib/api";
import { FormError } from "../../components/formParts";
import { Modal } from "../../components/Modal";
import { SIDES, sourceText } from "./memoryText";

const KINDS = [["rule", "Rule", "In the prompt in full"], ["fact", "Fact", "Only its title is in the prompt, opened when needed"]] as const;

/** `scope`: where a new line starts, the side of the page that is open. */
export function LineSheet({ slug, line, scope: side, view, onClose, onSaved }: {
  slug: string; line: MemoryLine | null; scope: MemoryLine["scope"]; view: MemoryView; onClose: () => void; onSaved: (l: MemoryLine) => void;
}) {
  const was = { kind: line?.kind ?? "rule", text: line?.text ?? "", title: line?.kind === "fact" ? line.title : "", topic: line?.kind === "fact" ? line.topic : "", scope: line?.scope ?? side } as const;
  const [kind, setKind] = useState<MemoryLine["kind"]>(was.kind);
  const [text, setText] = useState<string>(was.text);
  const [title, setTitle] = useState<string>(was.title);
  const [topic, setTopic] = useState<string>(was.topic);
  const [scope, setScope] = useState<MemoryLine["scope"]>(was.scope);
  // Only a rule that has the mark shows its box: it can be taken off here, not put on.
  const marked = line?.kind === "rule" && !!line.withUser;
  const [withUser, setWithUser] = useState(marked);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fact = kind === "fact";
  const now = text.trim();
  const patch: MemoryPatch = {
    ...(kind !== was.kind || !line ? { kind } : {}),
    ...(now !== was.text || !line ? { text: now } : {}),
    ...(scope !== was.scope || !line ? { scope } : {}),
    ...(!fact && withUser !== marked ? { withUser } : {}),
    ...(fact && title.trim() !== was.title ? { title: title.trim() } : {}),
    ...(fact && topic.trim() !== was.topic ? { topic: topic.trim() } : {}),
  };
  const changed = line ? Object.keys(patch).length > 0 : !!(now || title.trim() || topic.trim());
  const max = fact ? view.factMax : view.ruleMax;
  // An older rule over the limit may stay as it is.
  const long = now.length > max && !(line && !fact && now === was.text);
  const topics = [...new Set(view.facts.map((f) => f.topic))];
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      onSaved(await (line ? api.editMemory(slug, line.id, patch) : api.addMemory(slug, patch)));
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal title={line ? `Edit this ${was.kind}` : "Add to memory"} onClose={onClose} className="tp-sheet" guard={changed && !busy} guardKind="changes">
      {line && <p className="tp-sub">{sourceText(line)}</p>}
      <label className="tp-lab" htmlFor="mem-text">What should every teammate know?</label>
      <textarea id="mem-text" className="tp-field" rows={fact ? 5 : 3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Site visits are free." aria-describedby="mem-count" aria-invalid={long || undefined} autoFocus />
      <p id="mem-count" className={`tp-hint${long ? " bad" : ""}`}>{now.length} of {max} characters{long ? (fact ? ". Say it shorter." : ". Say it shorter, or save it as a fact.") : ""}</p>
      <div className="mem-picks" role="radiogroup" aria-label="Rule or fact">
        {KINDS.map(([id, name, note]) => (
          <label key={id} className="mem-pick"><input type="radio" name="mem-kind" value={id} checked={kind === id} onChange={() => setKind(id)} /><span>{name}<small>{note}</small></span></label>
        ))}
      </div>
      {marked && !fact && (
        <label className="mem-pick"><input type="checkbox" checked={withUser} onChange={(e) => setWithUser(e.target.checked)} /><span>Only when you’re there<small>Leaves out tasks that work alone, and meetings</small></span></label>
      )}
      {fact && (
        <>
          <label className="tp-lab" htmlFor="mem-title">Title</label>
          <input id="mem-title" className="tp-field" value={title} maxLength={view.titleMax} onChange={(e) => setTitle(e.target.value)} placeholder="Its first sentence, when you leave this empty" />
          <label className="tp-lab" htmlFor="mem-topic">Topic</label>
          <input id="mem-topic" className="tp-field" value={topic} maxLength={view.topicMax} onChange={(e) => setTopic(e.target.value)} placeholder="Prices" list="mem-topics" autoComplete="off" />
          <datalist id="mem-topics">{topics.map((t) => <option key={t} value={t} />)}</datalist>
        </>
      )}
      <div className="segmented tp-scope" role="radiogroup" aria-label="Which boards">
        {SIDES.map(([id, name]) => (
          <button key={id} type="button" role="radio" aria-checked={scope === id} className={scope === id ? "on" : undefined} onClick={() => setScope(id)}>{name}</button>
        ))}
      </div>
      <FormError>{err}</FormError>
      <div className="tp-foot">
        <button type="button" className="btn primary" onClick={() => void save()} disabled={busy || !now || !changed || long}>{busy ? "Saving…" : line ? "Save" : "Add"}</button>
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
      </div>
    </Modal>
  );
}
