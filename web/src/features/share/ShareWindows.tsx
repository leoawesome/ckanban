// Every sharing window, in one place at the app's root: Share, People and link, Stop, "Mark this ticket done?", the list
// of shared tickets and the one about the board's web address. Which one is open is in store.ts.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CheckIcon, ClockIcon, CloseIcon, CopyIcon, EyeIcon, LinkIcon, LockIcon } from "../../components/icons";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { FormError } from "../../components/formParts";
import { Modal } from "../../components/Modal";
import { tapFailed } from "../../components/tapFailed";
import { toast } from "../../components/toast";
import { useNow } from "../../hooks/useNow";
import { api, copy, copyLater, type ShareView } from "../../lib/api";
import { PersonFace } from "./PersonFace";
import { autoText, finishText, howLong, joinSaid, lastHere, nameList, peopleOf, removedText, stopText, stoppedText } from "./shareText";
import { answerJoin, dropShare, keepLink, onSharedDone, openShareWindow, putShare, shareOf, useLinkOf, useShareWindow, useShares, type ShareWindow } from "./store";
import { useStep } from "./useStep";

export const NAME_MAX = 40;

interface Props {
  onOpen: (slug: string, ticketId: string) => void;
  /** The window that sets up the board's own web address. */
  onSetup: () => void;
}

export function ShareWindows({ onOpen, onSetup }: Props) {
  const win = useShareWindow();
  const { unsaved } = useShares();
  const wasUnsaved = useRef(false);
  useEffect(() => {
    if (unsaved) toast("This change to sharing counts, but couldn't be saved. Free some disk space.", { tone: "error", same: "share-unsaved" });
    else if (wasUnsaved.current) toast("The change to sharing is saved now", { tone: "ok", same: "share-unsaved" });
    wasUnsaved.current = !!unsaved;
  }, [unsaved]);
  useEffect(() => { onSharedDone(() => toast("Done. Sharing has ended.", { tone: "ok" })); }, []);
  const share = win && "slug" in win ? shareOf(win.slug, win.ticketId) : null;
  // It ended elsewhere while its window was open.
  const gone = !!win && !share && (win.kind === "people" || win.kind === "stop");
  useEffect(() => { if (gone) openShareWindow(null); }, [gone]);
  if (!win || gone) return null;
  const close = () => openShareWindow(null);
  switch (win.kind) {
    case "setup": return <SetupWindow onClose={close} onSetup={() => { close(); onSetup(); }} />;
    case "share": return <StartWindow win={win} onClose={close} />;
    case "people": return <PeopleWindow key={share!.id} share={share!} fresh={!!win.copied} onClose={close} />;
    case "stop": return <StopQuestion share={share!} onKeep={() => openShareWindow(win.back ?? null)} />;
    case "finish": return (
      <ConfirmDialog title="Mark this ticket done?" confirmLabel="Mark done" cancelLabel="Not yet" tone="primary"
        onConfirm={() => win.answer(true)} onCancel={() => win.answer(false)}>
        <p>{finishText(share?.people.map((p) => p.name) ?? [])}</p>
      </ConfirmDialog>
    );
    case "all": return <AllWindow onClose={close} onOpen={(s) => { close(); onOpen(s.profile, s.ticketId); }} />;
  }
}

const Fine = ({ icon, children, className = "" }: { icon: ReactNode; children: ReactNode; className?: string }) =>
  <p className={`sh-fine${className ? ` ${className}` : ""}`}>{icon}<span>{children}</span></p>;

const Can = ({ title, items, yes }: { title: string; items: string[]; yes?: boolean }) => (
  <div className={yes ? "yes" : "no"}>
    <h4>{title}</h4>
    <ul>{items.map((t) => <li key={t}>{yes ? <CheckIcon size={16} aria-hidden /> : <CloseIcon size={16} aria-hidden />}<span>{t}</span></li>)}</ul>
  </div>
);

interface Switched { on: boolean; onChange: (on: boolean) => void; disabled?: boolean }

/** of: whose switch it is, for a screen reader, where several have the same words. */
function Switch({ title, hint, of, on, onChange, disabled }: Switched & { title: string; hint: string; of?: string }) {
  const id = useId();
  return (
    <label className="sh-switch">
      <span><b id={`${id}-l`}>{title}{of && <span className="sr-only">, {of}</span>}</b><small id={`${id}-h`}>{hint}</small></span>
      <input type="checkbox" role="switch" className="switch" checked={on} disabled={disabled} aria-labelledby={`${id}-l`} aria-describedby={`${id}-h`}
        onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

const AskSwitch = (p: Switched) => <Switch title="Ask me before someone new comes in" hint="You get an alert and let them in with one tap." {...p} />;

const Ends = () => (
  <Fine icon={<ClockIcon size={16} aria-hidden />}>
    The link works while this computer is on and awake. Sharing ends when the ticket is Done, or after 7 days without a visit. After a quiet day, the board asks if you still need it.
  </Fine>
);

const linkToast = () => toast("Link copied", { tone: "ok" });

function StartWindow({ win, onClose }: { win: Extract<ShareWindow, { kind: "share" | "setup" }>; onClose: () => void }) {
  const shares = useShares();
  const [name, setName] = useState(shares.ownerName ?? "");
  const [ask, setAsk] = useState(true);
  /** Another record has the address the board wanted: the name typed instead. */
  const [host, setHost] = useState<string | null>(null);
  const { busy, error, setError, step } = useStep<"make">();
  const id = useId();
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const nameField = useRef<HTMLInputElement>(null);
  const hostField = useRef<HTMLInputElement>(null);

  // The field opens while the button still works, when it can't take the cursor yet.
  const asksHost = host !== null && !busy && !!error;
  useEffect(() => { if (asksHost) hostField.current?.focus(); }, [asksHost]);

  const make = async () => {
    const made = (async () => {
      if (host !== null) await api.setShareAddress(host.trim());
      return api.startShare(win.slug, win.ticketId, { ownerName: name.trim(), ask });
    })();
    // Before anything is awaited: an iPhone copies only during the tap.
    const copied = copyLater(made.then((r) => r.link)).catch(() => false);
    try {
      const { share, link } = await made;
      keepLink(share.id, link);
      putShare(share);
      const ok = await copied;
      if (ok) linkToast();
      else toast("The link is ready. Copy it here.");
      if (open.current) openShareWindow({ kind: "people", slug: win.slug, ticketId: win.ticketId, copied: ok });
    } catch (e: any) {
      if (e?.code === "no-address") return openShareWindow({ ...win, kind: "setup" });
      if (e?.code === "already" && shareOf(win.slug, win.ticketId)) return openShareWindow({ kind: "people", slug: win.slug, ticketId: win.ticketId });
      if (e?.code === "name-taken") {
        const taken = String(e.body?.hostname ?? host ?? "");
        setHost(taken.replace(/^([^.]*)\./, "$1-2."));
        throw new Error(`${taken || "That address"} is in use for something else. Give shared tickets another name.`);
      }
      throw e;
    }
  };
  const submit = () => {
    if (!name.trim()) {
      setError("Type your name, so they know who shares this.");
      nameField.current?.focus();
      return;
    }
    void step("make", make);
  };

  return (
    <Modal title="Share this ticket" onClose={onClose} className="sh-modal" focusDialog>
      <form className="form sh-form" noValidate onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <p>Send a link to someone you trust. They type their name and join this ticket. No account needed.</p>
        <div className="sh-can">
          <Can yes title="They can" items={[`See this ticket as you do: the chat from the start, ${win.ai}'s steps, tasks, changes and files`, `Write, answer ${win.ai}'s questions and add files`]} />
          <Can title="They can't" items={[`Start ${win.ai}: you pass each message on with one tap`, "See your board, other tickets or settings", "Finish, move or delete the ticket"]} />
        </div>
        <Fine icon={<EyeIcon size={16} aria-hidden />} className="tell">
          Keys and passwords the board recognises show as ***. Everything else {win.ai} reads or writes on this ticket is visible, so share it only with people who may see that.
        </Fine>
        <label>Your name, as they see it
          <input ref={nameField} value={name} maxLength={NAME_MAX} autoComplete="off" disabled={!!busy} aria-invalid={!!error && !name.trim() || undefined}
            aria-describedby={error ? `${id}-e` : undefined} onChange={(e) => { setName(e.target.value); setError(null); }} />
        </label>
        {host !== null && (
          <label>Address for shared tickets
            <input ref={hostField} value={host} autoComplete="off" autoCapitalize="none" spellCheck={false} inputMode="url" disabled={!!busy}
              aria-describedby={error ? `${id}-e` : undefined} onChange={(e) => setHost(e.target.value)} />
          </label>
        )}
        <FormError id={`${id}-e`}>{error}</FormError>
        <AskSwitch on={ask} onChange={setAsk} disabled={!!busy} />
        <Ends />
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!!busy} aria-busy={!!busy}><LinkIcon size={14} aria-hidden /> {busy ? "Making the link…" : "Create and copy link"}</button>
        </div>
      </form>
    </Modal>
  );
}

function SetupWindow({ onClose, onSetup }: { onClose: () => void; onSetup: () => void }) {
  return (
    <Modal title="Share this ticket" onClose={onClose} className="sh-modal" focusDialog>
      <div className="form sh-form">
        <p>Someone else can only open this ticket if your board has a web address. You set that up once, with a Cloudflare account and a domain of your own.</p>
        <Fine icon={<LockIcon size={16} aria-hidden />}>
          Your own board stays behind your sign-in. Shared tickets get a second address that is open only while something is shared.
        </Fine>
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>Not now</button>
          <button type="button" className="btn primary" onClick={onSetup}>Set up the web address</button>
        </div>
      </div>
    </Modal>
  );
}

function PeopleWindow({ share: s, fresh, onClose }: { share: ShareView; fresh: boolean; onClose: () => void }) {
  const { ownerName, address } = useShares();
  const link = useLinkOf(s.id);
  const [copied, setCopied] = useState(fresh);
  const { busy, error, step } = useStep<string>();
  useNow();
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2400);
    return () => clearTimeout(t);
  }, [copied]);
  const names = s.people.map((p) => p.name);

  const copyLink = async () => {
    if (!link) return;
    if (!(await copy(link))) return void toast("Couldn't copy it. Select the link and copy it by hand.", { tone: "error" });
    setCopied(true);
    linkToast();
  };
  const renew = () => step("link", async () => {
    const r = await api.newShareLink(s.profile, s.ticketId);
    keepLink(r.share.id, r.link);
    putShare(r.share);
    setCopied(false);
    toast("New link made. The old one stopped working.", { tone: "ok" });
  });
  const remove = (id: string, name: string) => step(id, async () => {
    const asked = s.ask;
    putShare((await api.removePerson(s.profile, s.ticketId, id)).share);
    toast(removedText(name, asked));
  });
  const answer = (id: string, name: string, a: "let-in" | "not-now") => step(id, async () => {
    await answerJoin(s, id, name, a);
    toast(...joinSaid(name, a));
  });
  const setAuto = (id: string, auto: boolean) => step(id, async () => putShare((await api.updatePerson(s.profile, s.ticketId, id, { auto })).share));
  const setAsk = (ask: boolean) => step("ask", async () => putShare((await api.updateShare(s.profile, s.ticketId, { ask })).share));

  return (
    <Modal title={names.length ? `Shared with ${nameList(names)}` : "The link is ready"} onClose={onClose} className="sh-modal" focusDialog>
      <div className="form sh-form">
        <div>
          {link ? <>
            <div className="sh-link">
              <span className="sh-link-box"><LinkIcon size={16} aria-hidden /><span title={link}>{link.replace(/^https:\/\//, "")}</span></span>
              <button type="button" className={`btn${names.length ? "" : " primary"}`} onClick={() => void copyLink()}>
                {copied ? <><CheckIcon size={14} aria-hidden /> Copied</> : <><CopyIcon size={14} aria-hidden /> Copy</>}
              </button>
            </div>
            <p className="sh-fine sh-link-note">
              <span>Send it only to people you trust.</span>
              <button type="button" className="btn ghost small" disabled={!!busy} onClick={() => void renew()}>Make a new link</button>
            </p>
          </> : (
            <div className="sh-link lost">
              <p className="sh-fine"><span>Only the browser that made the link can copy it. A new one stops the old one; people who are in stay in.</span></p>
              <button type="button" className="btn" disabled={!!busy} onClick={() => void renew()}><LinkIcon size={14} aria-hidden /> Make a new link</button>
            </div>
          )}
          {address.state === "opening" && <p className="sh-fine" role="status"><span>The address is opening. The link works in about a minute.</span></p>}
          {address.state === "failed" && <FormError>The address for shared tickets doesn't open{address.error ? `: ${address.error}` : "."}</FormError>}
        </div>
        <div>
          <h4 className="sh-sub">People</h4>
          <ul className="sh-people">
            <li><PersonFace name={ownerName ?? "You"} color="owner" size={32} here /><span className="who"><b>{ownerName ?? "You"}</b><small>You</small></span></li>
            {s.people.map((p) => (
              <li key={p.id} className="sh-person">
                <PersonFace name={p.name} color={p.color} size={32} here={p.here} />
                <span className="who"><b>{p.name}</b><small className={p.here ? "here" : undefined}>{lastHere(p)}</small></span>
                <button type="button" className="btn" aria-label={`Remove ${p.name}`} disabled={!!busy} onClick={() => void remove(p.id, p.name)}>Remove</button>
                <Switch title="Send without asking me" hint={autoText(p.name, !!p.auto, s.ai ? `@${s.ai}` : "your teammate")} of={p.name} on={!!p.auto} disabled={!!busy} onChange={(on) => void setAuto(p.id, on)} />
              </li>
            ))}
            {/* Somebody asks while this window covers the banner. */}
            {s.joins.map((p) => (
              <li key={p.id}>
                <PersonFace name={p.name} color={0} size={32} />
                <span className="who"><b>{p.name}</b><small role="status">Wants to join</small></span>
                <button type="button" className="btn" aria-label={`Not now, ${p.name}`} disabled={!!busy} onClick={() => void answer(p.id, p.name, "not-now")}>Not now</button>
                <button type="button" className="btn primary" aria-label={`Let in ${p.name}`} disabled={!!busy} onClick={() => void answer(p.id, p.name, "let-in")}>Let in</button>
              </li>
            ))}
            {!s.people.length && !s.joins.length && <li className="muted">Nobody else yet. You get an alert when someone opens the link.</li>}
          </ul>
          {!s.ask && s.people.length > 0 && (
            <p className="sh-fine"><span>If you remove someone, the board starts asking you before anyone new comes in, so they can't come back unseen.</span></p>
          )}
        </div>
        <AskSwitch on={s.ask} onChange={(on) => void setAsk(on)} disabled={!!busy} />
        <Ends />
        <FormError>{error}</FormError>
        <div className="form-actions">
          <button type="button" className="btn ghost danger-text" onClick={() => openShareWindow({ kind: "stop", slug: s.profile, ticketId: s.ticketId, back: { kind: "people", slug: s.profile, ticketId: s.ticketId } })}>Stop sharing</button>
          <button type="button" className="btn" onClick={onClose}>Close</button>
        </div>
      </div>
    </Modal>
  );
}

async function stop(s: ShareView) {
  try {
    await api.stopShare(s.profile, s.ticketId);
  } catch (e: any) {
    // It ended meanwhile: what the user wanted.
    if (e?.status !== 404) throw e;
  }
  dropShare(s.id);
}

function StopQuestion({ share: s, onKeep }: { share: ShareView; onKeep: () => void }) {
  const names = s.people.map((p) => p.name);
  return (
    <ConfirmDialog title="Stop sharing this ticket?" confirmLabel="Stop sharing" cancelLabel="Keep sharing" busyLabel="Stopping…" onCancel={onKeep}
      onConfirm={async () => {
        await stop(s);
        openShareWindow(null);
        toast(stoppedText(names));
      }}>
      <p>{stopText(names)}</p>
    </ConfirmDialog>
  );
}

function AllWindow({ onClose, onOpen }: { onClose: () => void; onOpen: (s: ShareView) => void }) {
  const { shares } = useShares();
  const [busy, setBusy] = useState(false);
  useNow();
  useEffect(() => { if (!shares.length) onClose(); }, [shares.length]);
  const end = async (list: ShareView[]) => {
    if (busy) return;
    setBusy(true);
    try {
      for (const s of list) await stop(s);
      toast(list.length > 1 ? `Sharing stopped for ${list.length === 2 ? "both" : `all ${list.length}`} tickets` : stoppedText(peopleOf(list)));
      if (shares.length - list.length < 2) onClose();
    } catch (e) {
      tapFailed(e, "stop sharing", list.length === 1 ? list[0].title : null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Shared tickets" onClose={onClose} className="sh-modal" focusDialog>
      <div className="form sh-form">
        <ul className="sh-people sh-tickets">
          {shares.map((s) => (
            <li key={s.id}>
              {s.people.length ? <PersonFace name={s.people[0].name} color={s.people[0].color} size={32} /> : <span className="sh-no-one"><LinkIcon size={16} aria-hidden /></span>}
              <button type="button" className="who" onClick={() => onOpen(s)}>
                <b>{s.title}</b><small>{s.people.length ? `With ${nameList(s.people.map((p) => p.name))}` : "Link is open"}, {howLong(s.since)}</small>
              </button>
              <button type="button" className="btn" disabled={busy} aria-label={`Stop sharing ${s.title}`} onClick={() => void end([s])}>Stop</button>
            </li>
          ))}
        </ul>
        <div className="form-actions">
          {shares.length > 1 && <button type="button" className="btn ghost danger-text" disabled={busy} onClick={() => void end([...shares])}>{shares.length === 2 ? "Stop both" : `Stop all ${shares.length}`}</button>}
          <button type="button" className="btn" onClick={onClose}>Close</button>
        </div>
      </div>
    </Modal>
  );
}
