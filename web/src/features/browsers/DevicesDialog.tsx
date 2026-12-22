import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, subscribe, type DeviceUser, type DeviceView } from "../../lib/api";
import { Modal, useFormDirty } from "../../components/Modal";
import { EmptyState, FormError, LoadState } from "../../components/formParts";
import { DevicesIcon, PlusIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { heldFor } from "../helper/Needs";
import { timeAgo } from "../../lib/time";
import { useNow } from "../../hooks/useNow";

/**
 * Devices (from the ⌘K search): the shared device list every board's runs take from (server: devices.ts). Each device has a
 * description and how many tickets may use it at once; the screen shows who uses it and who waits, live, and the
 * user can free a stuck hold.
 */
export function DevicesDialog({ board, onClose, onOpenTicket }: {
  /** The open board's slug: users on other boards get their board's name next to the title. */
  board: string | null;
  onClose: () => void;
  onOpenTicket?: (board: string, id: string) => void;
}) {
  const [devices, setDevices] = useState<DeviceView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  useNow();

  // Mutation responses are whole, unversioned lists. If another request
  // overlaps, neither response order nor start order tells us which is newer.
  const requests = useRef({ read: 0, reading: false, writes: 0, overlap: false });
  const [checking, setChecking] = useState(false);
  const load = useCallback(async () => {
    const state = requests.current;
    const id = ++state.read;
    if (state.writes) state.overlap = true;
    state.reading = true;
    setChecking(true);
    setError(null);
    try {
      const result = await api.devices();
      if (id === state.read) setDevices(result);
    } catch (e) {
      if (id === state.read) setError((e as Error).message);
    } finally {
      if (id === state.read) {
        state.reading = false;
        setChecking(false);
      }
    }
  }, []);
  useEffect(() => {
    void load();
    return subscribe((e) => e.type === "devices.updated" && void load());
  }, [load]);

  const act = async (fn: () => Promise<DeviceView[]>): Promise<string | null> => {
    const state = requests.current;
    if (state.reading || state.writes) state.overlap = true;
    state.writes++;
    try {
      const result = await fn();
      if (state.overlap) void load();
      else setDevices(result);
      return null;
    } catch (e) {
      return (e as Error).message;
    } finally {
      if (--state.writes === 0) state.overlap = false;
    }
  };

  // Keep the keyed editor mounted only while it has unsaved input.
  const [drafts, setDrafts] = useState<Map<string, DeviceView>>(() => new Map());
  const retain = useCallback((device: DeviceView, dirty: boolean) => {
    setDrafts(previous => {
      if (dirty ? previous.get(device.name) === device : !previous.has(device.name)) return previous;
      const next = new Map(previous);
      if (dirty) next.set(device.name, device);
      else next.delete(device.name);
      return next;
    });
  }, []);
  const names = new Set(devices?.map(d => d.name));
  const missing = [...drafts.values()].filter(d => !names.has(d.name));
  const remove = async (d: DeviceView) => {
    const failed = await act(() => api.deleteDevice(d.name));
    if (!failed) toast(`Removed ${d.name}`, { action: { label: "Undo", run: () => { void act(() => api.saveDevice({ name: d.name, description: d.description, capacity: d.capacity })); } } });
    return failed;
  };

  return (
    <Modal title="Devices" onClose={onClose} focusDialog>
      <div className="devices">
        <p className="muted small devices-intro">
          Things only a few tickets can use at once. Your teammate asks for one just before it uses it and lets go when done. Shared by every board.
        </p>
        {devices && (devices.length > 0 || missing.length > 0) && !adding && (
          <button className="btn small icon-label device-new-btn" onClick={() => setAdding(true)}><PlusIcon size={14} aria-hidden /> New device</button>
        )}
        {adding && <AddDevice onCancel={() => setAdding(false)} onAdd={async (input) => {
          const failed = await act(() => api.saveDevice(input));
          if (!failed) setAdding(false);
          return failed;
        }} />}
        {!devices && <LoadState error={error} onRetry={load} rows={3} className="devices-loading" />}
        {devices?.length === 0 && !missing.length && !adding && (
          <EmptyState icon={<DevicesIcon size={20} />} title="No devices yet"
            actions={<button className="btn primary icon-label" onClick={() => setAdding(true)}><PlusIcon size={14} aria-hidden /> New device</button>}>
            For example "chrome-whatsapp": a browser signed in to one account. Your teammate also adds one the first time it asks for a name that isn't here.
          </EmptyState>
        )}
        {devices && error && <LoadState error={error} onRetry={load} />}
        {devices?.concat(missing).map((d) => (
          <DeviceRow key={d.name} device={d} missing={!names.has(d.name)} retain={retain}
            checking={checking} unavailable={error !== null} board={board} onOpenTicket={onOpenTicket}
            onSave={(patch) => act(() => api.saveDevice({ name: d.name, ...patch }))}
            onRemove={() => remove(d)}
            onFree={(u) => act(() => api.freeDevice(d.name, u.slug, u.id))} />
        ))}
      </div>
    </Modal>
  );
}

function DeviceRow({ device, missing, retain, checking, unavailable, board, onSave, onRemove, onFree, onOpenTicket }: {
  device: DeviceView;
  missing: boolean;
  retain: (device: DeviceView, dirty: boolean) => void;
  checking: boolean;
  unavailable: boolean;
  board: string | null;
  onSave: (patch: { description?: string; capacity?: number }) => Promise<string | null>;
  onRemove: () => Promise<string | null>;
  onFree: (u: DeviceUser) => Promise<string | null>;
  onOpenTicket?: (board: string, id: string) => void;
}) {
  // Untouched fields follow live updates. Each keystroke gets a new object,
  // even when it restores the submitted text. Cancel ends the whole session.
  const [draft, setDraft] = useState<{
    session: symbol;
    error?: string;
    desc?: { value: string };
    cap?: { value: string };
  } | null>(null);
  // A re-created device with the same name must not inherit a removed draft.
  const [removed, setRemoved] = useState<DeviceView | null>(null);
  if (missing && draft && !removed) setRemoved(device);
  const d = removed ?? device;
  const editing = draft !== null;
  const desc = draft?.desc?.value ?? d.description;
  const cap = draft?.cap?.value ?? String(d.capacity);
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [rowErr, setRowErr] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  // A deliberate return to the old value is still an edit until we know
  // whether the previous request changed that value on the server.
  const uncertain = (saving || checking || unavailable) && !!(draft?.desc || draft?.cap);
  const dirty = editing && (!!removed || uncertain || desc !== d.description || cap !== String(d.capacity));
  useFormDirty(dirty);
  useLayoutEffect(() => retain(d, dirty), [retain, d, dirty]);
  const blocked = !!removed || checking || unavailable || removing;
  const startEdit = () => {
    setRowErr(null);
    if (removed) setRemoved(null);
    setDraft(editing ? null : { session: Symbol() });
  };
  const run = async (fn: () => Promise<string | null>) => {
    setRowErr(null);
    const failed = await fn();
    setRowErr(failed);
    return !failed;
  };
  const save = async () => {
    if (!draft || blocked || pending.current) return;
    const n = Math.floor(Number(cap));
    const patch: { description?: string; capacity?: number } = {};
    if (desc !== d.description) patch.description = desc;
    if (Number.isFinite(n) && n >= 1 && Math.min(50, n) !== d.capacity) patch.capacity = Math.min(50, n);
    if (!Object.keys(patch).length) return setDraft(null);
    pending.current = true;
    setSaving(true);
    setRowErr(null);
    const failed = await onSave(patch);
    pending.current = false;
    setSaving(false);
    if (failed) {
      setDraft(current => current?.session === draft.session ? { ...current, error: failed } : current);
      return;
    }
    setDraft(current => {
      if (!current || current.session !== draft.session) return current;
      if (current === draft) return null;
      return {
        session: current.session,
        desc: current.desc === draft.desc ? undefined : current.desc,
        cap: current.cap === draft.cap ? undefined : current.cap,
      };
    });
  };
  const who = (u: DeviceUser) => (
    <>
      {onOpenTicket && u.kind !== "chat"
        ? <button className="link-btn device-ticket" onClick={() => onOpenTicket(u.slug, u.id)}>{u.title ?? u.id}</button>
        : <span className="device-ticket">{u.title ?? u.id}</span>}
      {u.slug !== board && <span className="muted"> · {u.board}</span>}
    </>
  );
  const tag = d.addedByClaude && (
    <span className="device-pill new" title="Your teammate asked for this name, so the board added it. Describe it so every teammate knows what it is.">Added by your teammate</span>
  );
  const busy = d.using.length > 0 || d.waiting.length > 0;
  return (
    <div className="device">
      <div className="device-head">
        <span className="device-name">{d.name}</span>
        {d.capacity > 1 && <span className="device-cap-note muted">{d.capacity} at once</span>}
        <button className="btn ghost small device-edit-btn" aria-expanded={editing} onClick={startEdit}>{removed ? "Discard" : editing ? "Cancel" : "Edit"}</button>
      </div>
      {editing ? (
        <form className="device-edit"
          onKeyDown={(e) => { if (e.key === "Enter" && e.repeat) e.preventDefault(); }}
          onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <label className="device-field">
            <span>What it is</span>
            <input readOnly={!!removed} value={desc} onChange={(e) => setDraft({ ...draft, desc: { value: e.target.value } })} autoFocus maxLength={300}
              placeholder="e.g. Chrome tab signed in to WhatsApp Web as Leo" />
          </label>
          <div className="device-edit-row">
            <label className="device-cap" title="How many tickets may use it at once">
              <input type="number" min={1} max={50} inputMode="numeric" readOnly={!!removed} value={cap} aria-label={`How many tickets may use ${d.name} at once`}
                onChange={(e) => setDraft({ ...draft, cap: { value: e.target.value } })} />
              at once
            </label>
            <span className="spacer" />
            <button className="btn primary small" type="submit" disabled={saving || blocked}>{saving ? "Saving…" : checking ? "Checking…" : "Save"}</button>
          </div>
          {/* Away from Save, so a thumb can't hit it by mistake; Undo brings it back. */}
          {removed ? <FormError>This device was removed. Copy your changes before discarding them.</FormError> :
          <div className="form-danger device-danger">
            <button className="btn ghost danger small" type="button" onClick={async () => {
              setRemoving(true);
              await run(onRemove);
              setRemoving(false);
            }}
              disabled={removing || saving || d.using.length > 0 || d.waiting.length > 0} title={d.using.length || d.waiting.length ? "Free it first" : "Remove it from the list"}>Remove {d.name}</button>
            {(d.using.length > 0 || d.waiting.length > 0) && <span className="muted small">Free it first to remove it.</span>}
          </div>}
        </form>
      ) : d.description && <div className="device-desc">{d.description}</div>}
      {!removed && <div className="device-status">
        {d.using.map((u, i) => (
          <div key={`${u.slug}/${u.id}`} className="device-use">
            <span className="device-pill using">Using · {heldFor(u.since)}</span>
            {who(u)}
            {d.capacity > 1 && i === d.using.length - 1 && <span className="muted"> · {d.using.length} of {d.capacity} in use</span>}
            <button className="link-btn device-free" title={u.kind === "chat"
              ? "Free this browser. The chat can use it again when nobody is waiting."
              : "Take it from this ticket. The ticket keeps running; its next request waits in line."} onClick={() => void run(() => onFree(u))}>Free it</button>
          </div>
        ))}
        {d.waiting.map((u) => (
          <div key={`w:${u.slug}/${u.id}`} className="device-use">
            <span className="device-pill wait">Waiting · {heldFor(u.since)}</span>
            {who(u)}
          </div>
        ))}
        {!d.using.length && !d.waiting.length && (
          <div className="device-use">
            <span className="device-pill free">Free</span>
            {d.lastUsedAt && <span className="muted"> · last used {timeAgo(d.lastUsedAt)}</span>}
            {tag}
          </div>
        )}
        {busy && tag && <div className="device-use">{tag}</div>}
      </div>}
      <FormError>{rowErr ?? (saving ? null : draft?.error)}</FormError>
    </div>
  );
}

function AddDevice({ onAdd, onCancel }: { onAdd: (input: { name: string; description: string; capacity: number }) => Promise<string | null>; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [capacity, setCapacity] = useState("1");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useFormDirty(!busy && !!(name.trim() || description.trim()));
  return (
    <form className="device device-new" onSubmit={async (e) => {
      e.preventDefault();
      if (!name.trim() || busy) return;
      setBusy(true);
      setErr(await onAdd({ name: name.trim().toLowerCase(), description, capacity: Math.max(1, Math.floor(Number(capacity)) || 1) }));
      setBusy(false);
    }}>
      <div className="device-head">
        <label className="device-field device-name-field">
          <span>Name<span className="req" aria-hidden>*</span></span>
          <input className="device-name-input" value={name} onChange={(e) => setName(e.target.value)} autoFocus aria-required="true"
            placeholder="chrome-whatsapp" spellCheck={false} autoComplete="off" autoCapitalize="off" autoCorrect="off" aria-describedby="device-name-help" />
        </label>
        <label className="device-cap">
          at once
          <input type="number" min={1} max={50} inputMode="numeric" value={capacity} onChange={(e) => setCapacity(e.target.value)} aria-label="How many tickets may use it at once" />
        </label>
      </div>
      <span id="device-name-help" className="muted small">Use a specific name: "chrome-whatsapp", not "chrome", so tickets only wait for the thing they share.</span>
      <label className="device-field">
        <span>What it is</span>
        <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300}
          placeholder="e.g. Chrome tab signed in to WhatsApp Web as Leo" />
      </label>
      <FormError>{err}</FormError>
      <div className="device-edit-actions">
        {!name.trim() && <span className="why-off device-why">Add a name to save it.</span>}
        <button className="btn ghost small" type="button" onClick={onCancel}>Cancel</button>
        <button className="btn primary small" type="submit" disabled={!name.trim() || busy}>{busy ? "Adding…" : "Add device"}</button>
      </div>
    </form>
  );
}
