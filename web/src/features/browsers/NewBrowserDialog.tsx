import { useEffect, useId, useMemo, useState } from "react";
import { api, type BrowsersState, type ChromeProfile, type ChromeProfileSite } from "../../lib/api";
import { Modal, useFormDirty } from "../../components/Modal";
import { Select } from "../../components/Select";
import { FormError } from "../../components/formParts";
import { machine } from "../../lib/host";

/** Where a ticked Google site sends the user to sign in by hand. */
const GOOGLE_SIGN_IN = "https://accounts.google.com/";

type Sharing = "shared" | "single";

/** Pages only one tab can use: a new browser named like this starts as one task at a time (as the server does). */
const singleByName = (name: string) => /whatsapp/i.test(name);

/**
 * New browser (mockup c), two steps: name, what it is for, logins (start empty or copy from a Chrome profile) and
 * sharing; then the profile's signed-in sites to tick, Google sites shown as "sign in by hand". With `importInto` it
 * is "Import more logins" for that browser: step 2 only, with the profile picked on top.
 */
export function NewBrowserDialog({ importInto, onClose, onDone }: {
  /** Import more logins into this browser (its id and name) instead of making a new one. */
  importInto?: { id: string; name: string } | null;
  onClose: () => void;
  /** The browser made or filled, what the copy said, and the board's browsers after it. */
  onDone: (id: string, message: string | null, state: BrowsersState) => void;
}) {
  const ids = useId();
  const importing = !!importInto;
  const [step, setStep] = useState<1 | 2>(importing ? 2 : 1);
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [copy, setCopy] = useState(true);
  const [sharing, setSharing] = useState<Sharing>("shared");
  /** The user picked a sharing mode themselves (else it follows the name). */
  const [sharingSet, setSharingSet] = useState(false);
  const [profiles, setProfiles] = useState<ChromeProfile[] | null>(null);
  const [profile, setProfile] = useState("");
  const [sites, setSites] = useState<{ folder: string; list: ChromeProfileSite[] } | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Made in this window already (a copy failed after it was made): a retry copies into it, never makes a second one. */
  const [made, setMade] = useState<string | null>(importInto?.id ?? null);
  useFormDirty(!busy && (!!name.trim() || !!note.trim() || ticked.size > 0));

  useEffect(() => {
    api.chromeProfiles().then((r) => {
      setProfiles(r.profiles);
      setProfile((p) => p || r.profiles[0]?.folder || "");
      if (!r.profiles.length) setCopy(false);
    }, (e) => { setProfiles([]); setCopy(false); setError(e.message); });
  }, []);
  useEffect(() => { if (!sharingSet) setSharing(singleByName(name) ? "single" : "shared"); }, [name, sharingSet]);

  // A profile's sites, loaded when step 2 shows it (one profile's list, fetched once per pick).
  useEffect(() => {
    if (step !== 2 || !profile || sites?.folder === profile) return;
    let live = true;
    setSites(null);
    setTicked(new Set());
    setError(null);
    api.chromeProfileSites(profile).then((r) => live && setSites({ folder: profile, list: r.sites }), (e) => live && setError(e.message));
    return () => { live = false; };
  }, [step, profile]);

  const profileName = profiles?.find((p) => p.folder === profile)?.name ?? "";
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (sites?.list ?? []).filter((s) => !q || s.site.toLowerCase().includes(q));
  }, [sites, search]);
  const googleTicked = (sites?.list ?? []).some((s) => s.google && ticked.has(s.site));
  const copyCount = (sites?.list ?? []).filter((s) => !s.google && ticked.has(s.site)).length;

  /** Makes the new browser once (step 1's fields); its id. */
  const make = async (): Promise<{ id: string; state: BrowsersState | null }> => {
    if (made) return { id: made, state: null };
    const r = await api.addBoardBrowser({ name: name.trim(), ...(note.trim() ? { note: note.trim() } : {}), sharing });
    setMade(r.added);
    return { id: r.added, state: r };
  };

  const next = async () => {
    if (!name.trim()) return;
    if (copy && profile) { setError(null); setStep(2); return; }
    setBusy("add");
    setError(null);
    try {
      const { id, state } = await make();
      onDone(id, null, state ?? await api.browsers());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const copyNow = async () => {
    setBusy("copy");
    setError(null);
    let madeNow = !!made;
    try {
      const { id } = await make();
      madeNow = true;
      const list = [...ticked];
      const r = await api.copyLogins(id, profile, list);
      const message = r.message;
      if (googleTicked) {
        // Its page says that the window is open and what closing it does.
        await api.signInBoardBrowser(id, GOOGLE_SIGN_IN);
      }
      onDone(id, message, await api.browsers());
    } catch (e) {
      setError(madeNow && !importing
        ? `${(e as Error).message} The browser was added; you can import its logins again from its page.`
        : (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const toggle = (site: string, on: boolean) => setTicked((t) => {
    const n = new Set(t);
    if (on) n.add(site); else n.delete(site);
    return n;
  });

  if (step === 1) {
    return (
      <Modal title="New browser" onClose={onClose} className="bw-new">
        <div className="bw-new-body">
          <p className="muted small bw-step">Step 1 of 2: name it, pick logins and sharing</p>
          <label className="field-label" htmlFor={`${ids}-name`}>Name<span className="req" aria-hidden>*</span></label>
          <input id={`${ids}-name`} value={name} maxLength={40} placeholder="e.g. Fatt Interior Google" aria-required="true" autoFocus
            onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void next(); }} />
          <label className="field-label" htmlFor={`${ids}-note`}>What it is for <span className="muted">(every AI reads this)</span></label>
          <input id={`${ids}-note`} value={note} maxLength={120} placeholder="e.g. Google Business Profile, Gmail and Drive"
            onChange={(e) => setNote(e.target.value)} />

          <div className="field-label" id={`${ids}-logins`}>Logins</div>
          <div className="bw-choice" role="radiogroup" aria-labelledby={`${ids}-logins`}>
            <label className={`bw-opt${!copy ? " on" : ""}`}>
              <input type="radio" name={`${ids}-logins`} checked={!copy} onChange={() => setCopy(false)} />
              <span className="bw-opt-text"><span className="bw-opt-title">Start empty</span><span className="bw-opt-sub">You sign in to each site in its window.</span></span>
            </label>
            <label className={`bw-opt${copy ? " on" : ""}${profiles && !profiles.length ? " off" : ""}`}>
              <input type="radio" name={`${ids}-logins`} checked={copy} disabled={!!profiles && !profiles.length} onChange={() => setCopy(true)} />
              <span className="bw-opt-text">
                <span className="bw-opt-title">Copy logins from a Chrome profile</span>
                <span className="bw-opt-sub">{profiles && !profiles.length ? `No Chrome profiles found on this ${machine()}.` : "A one-time copy. Your Chrome isn't changed."}</span>
              </span>
            </label>
            {copy && profiles && profiles.length > 0 && (
              <div className="bw-sub">
                <Select ariaLabel="Chrome profile" value={profile} onChange={setProfile}
                  options={profiles.map((p) => ({ value: p.folder, label: p.name }))} />
              </div>
            )}
          </div>

          <div className="field-label" id={`${ids}-sharing`}>Sharing</div>
          <SharingChoice name={`${ids}-sharing`} value={sharing} onChange={(v) => { setSharing(v); setSharingSet(true); }} short labelledBy={`${ids}-sharing`} />
          <FormError>{error}</FormError>
          <div className="bw-foot">
            {!name.trim() && <span className="why-off">Give it a name.</span>}
            <button type="button" className="btn" onClick={onClose}>Cancel</button>
            <button type="button" className="btn primary" disabled={!name.trim() || !!busy || (copy && !profile)} onClick={() => void next()}>
              {busy ? "Adding…" : copy ? "Next: pick sites" : "Add browser"}
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  const sitesLabel = `${copyCount} site${copyCount === 1 ? "" : "s"}`;
  return (
    <Modal title={importing ? `Import logins into ${importInto!.name}` : "Copy which logins?"} onClose={onClose} className="bw-new">
      <div className="bw-new-body">
        {!importing && <p className="muted small bw-step">Step 2 of 2: pick which sites to copy from “{profileName}”</p>}
        {importing && profiles && profiles.length > 0 && (
          <>
            <div className="field-label" id={`${ids}-from`}>From Chrome profile</div>
            <Select ariaLabel="Chrome profile" value={profile} onChange={setProfile} options={profiles.map((p) => ({ value: p.folder, label: p.name }))} />
          </>
        )}
        {importing && profiles && !profiles.length && <p className="muted small">No Chrome profiles found on this {machine()}.</p>}
        {sites && (
          <p className="muted small bw-p">
            Found {sites.list.length} site{sites.list.length === 1 ? "" : "s"} signed in on Chrome “{profileName}”. Your {machine()} asks for its password once to read them.
          </p>
        )}
        {!sites && profile && !error && <p className="muted small bw-p"><span className="spinner" /> Reading the sites signed in on “{profileName}”…</p>}
        {sites && sites.list.length > 0 && (
          <>
            <input type="search" value={search} placeholder="Search sites" aria-label="Search sites" autoCapitalize="off" autoCorrect="off"
              onChange={(e) => setSearch(e.target.value)} />
            <div className="bw-sites" role="group" aria-label="Sites to copy">
              {shown.map((s) => {
                const id = `${ids}-site-${s.site}`;
                return (
                  <label key={s.site} htmlFor={id} className="bw-site">
                    <input id={id} type="checkbox" checked={ticked.has(s.site)} onChange={(e) => toggle(s.site, e.target.checked)} />
                    <span className="bw-site-name">{s.site}</span>
                    {s.google && <span className="muted small">sign in by hand</span>}
                  </label>
                );
              })}
              {!shown.length && <p className="muted small bw-sites-none">No site matches “{search.trim()}”.</p>}
            </div>
          </>
        )}
        {googleTicked && (
          <div className="bw-warn">
            Google accounts can't be copied (Google signs copied logins out). After this, the browser opens on your {machine()} at the Google sign-in page: sign in once there.
          </div>
        )}
        <FormError>{error}</FormError>
        <div className="bw-foot">
          {sites && !ticked.size && <span className="why-off">Tick the sites to copy.</span>}
          {importing
            ? <button type="button" className="btn" onClick={onClose}>Cancel</button>
            : <button type="button" className="btn" disabled={!!busy || !!made} onClick={() => { setStep(1); setError(null); }}>Back</button>}
          <button type="button" className="btn primary" disabled={!!busy || !ticked.size || !profile} onClick={() => void copyNow()}>
            {busy ? "Copying…" : copyCount && googleTicked ? `Copy ${sitesLabel} and open` : copyCount ? `Copy ${sitesLabel}` : "Open to sign in"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Several tasks at once (each in its own tab) or one at a time (the others wait), as radio cards. */
export function SharingChoice({ name, value, onChange, short, labelledBy, disabled }: {
  name: string;
  value: Sharing;
  onChange: (v: Sharing) => void;
  /** One line each (the new browser window), else with the explanation under each. */
  short?: boolean;
  labelledBy?: string;
  disabled?: boolean;
}) {
  const opt = (v: Sharing, title: string, sub: string) => (
    <label className={`bw-opt${value === v ? " on" : ""}`}>
      <input type="radio" name={name} checked={value === v} disabled={disabled} onChange={() => onChange(v)} />
      <span className="bw-opt-text">
        <span className="bw-opt-title">{title}</span>
        {!short && <span className="bw-opt-sub">{sub}</span>}
      </span>
    </label>
  );
  return (
    <div className="bw-choice" role="radiogroup" aria-labelledby={labelledBy}>
      {opt("shared", "Several tasks at once, each in its own tab", "For normal websites.")}
      {opt("single", short ? "One task at a time, others wait (WhatsApp and similar)" : "One task at a time, others wait their turn",
        "For pages only one tab can use, like WhatsApp Web.")}
    </div>
  );
}
