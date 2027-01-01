// Setup's last step: the first teammate sits down at the desk. Everything is filled in from the AI that is signed in, so
// one tap on "Welcome Claude" is enough; the name, the face and the AI can be changed first. No AI signed in: the desk is empty, with the ways to sign in. After
// that comes the first ticket (FirstTicket), which can be left out. Full screen, on desktop and phone.
import { useEffect, useRef, useState } from "react";
import { CheckIcon, DiceIcon } from "../../components/icons";
import { useSetupVisit } from "./setupVisit";
import { useSetupGallery } from "./useSetupGallery";
import { FormError } from "../../components/formParts";
import { Modal } from "../../components/Modal";
import { offeredAis, useProviders } from "../../hooks/useProviders";
import { usePhone } from "../../hooks/usePhone";
import { api, subscribe, type Ticket } from "../../lib/api";
import type { Teammate, Teammates, TeammateGallery } from "../../lib/api/types/huddle";
import { machine } from "../../lib/host";
import { PROVIDERS, type ProviderId } from "../../lib/models";
import { toast } from "../../components/toast";
import { avatarFor, botName, type AvatarLook } from "../avatar/avatarLook";
import { loadAvatars, saveAvatar, useSavedAvatars } from "../avatar/AvatarFace";
import { DeskFace } from "../desk/DeskFace";
import { deskMate } from "../desk/desk";
import { AiSheet, startModel } from "./AiSheet";
import { FirstTicket } from "./FirstTicket";
import { GetAi, aiHere } from "./GetAi";
import { FaceGrid, JoinStage, NamePlate, RunsLine } from "./JoinStage";
import { roleLook, firstHello, firstJobs, handleOf, HELLO, nameProblem, SOFTWARE, surpriseLook } from "./joinText";

type Props = {
  slug: string;
  /** Right after the board was made: "3 of 3" in the corner. */
  step?: boolean;
  /** The teammate is made: the board's list changed. */
  onMade: (mates: Teammates) => void;
  /** The first ticket started. */
  onStarted: (t: Ticket) => void;
  /** From the Chat page, before there is a board: no first ticket, the chat is where work begins. */
  forChat?: boolean;
  /** To the board: skipped, looked around first, or done. */
  onClose: (completed?: boolean) => void;
};

export function FirstTeammate(props: Props) {
  return <Setup key={props.slug} {...props} />;
}

function Setup({ slug, step, forChat, onMade, onStarted, onClose }: Props) {
  const phone = usePhone();
  const saved = useSavedAvatars();
  const providers = useProviders();
  const { gallery, error: loadError, load } = useSetupGallery(slug);
  useEffect(() => subscribe((e) => { if (e.type === "claude-signin.updated") void load(); }), [load]);

  const [ai, setAi] = useState<ProviderId | null>(null);
  // The suggested product name is editable. The starter face stays the same across agents.
  const [typed, setTyped] = useState<string | null>(null);
  const [look, setLook] = useState<AvatarLook | null>(null);
  const [line, setLine] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const visit = useSetupVisit(busy);
  const [err, setErr] = useState<string | null>(null);
  const [made, setMade] = useState<Teammate | null>(null);

  const ready = PROVIDERS.filter((id) => gallery?.ais.find((a) => a.id === id)?.ready);
  // The board's own AI first, then the first one signed in. One signed in a moment later never takes the seat.
  const first = gallery && ready.includes(gallery.default.provider) ? gallery.default.provider : ready[0] ?? null;
  const initialAi = useRef<ProviderId | null>(null);
  useEffect(() => {
    if (!ai && first) {
      initialAi.current = first;
      setAi(first);
    }
  }, [ai, first]);
  const on = ai ?? first;

  const aiName = on ? botName(saved, on) : "";
  const name = typed?.trim().replace(/\s+/g, " ") || aiName;
  const handle = handleOf(name) || on || "";
  const face = look ?? roleLook(`${name} ${handle}`, gallery?.faces);
  const problem = on && nameProblem(handle, [], on);
  const says = line ?? firstHello(name);

  const pickFace = (l: AvatarLook) => { setLook(l); setLine(HELLO[l.animal]); };
  const welcome = async () => {
    if (!on || !face || busy || problem) return;
    setBusy(true);
    setErr(null);
    try {
      const mates = await api.firstTeammate(slug, { ai: on, name, also: [] });
      const me = mates.teammates.find((m) => m.isDefault);
      if (!me) throw new Error("No default teammate was saved.");
      // A saved bot owns its face even when other bots use the same Agent.
      const identity = me.botId ?? me.name;
      if (look) await saveAvatar(identity, look).catch(() => toast("Couldn’t save the face. Change it in Team."));
      else await loadAvatars(true);
      if (!visit.current()) return;
      onMade(mates);
      if (forChat) onClose(true);
      else setMade(me);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (made && face) {
    return (
      <Modal dirtyRef={visit.dirtyRef} title={`Give ${made.label} a first ticket`} onClose={() => { if (!busy) onClose(true); }} className="jn-full" bare focusDialog>
        <FirstTicket slug={slug} mate={made} look={avatarFor(made.botId ?? made.name, saved)} onStarted={(ticket) => { if (visit.current()) onStarted(ticket); }} busy={busy} setBusy={setBusy} />
      </Modal>
    );
  }
  if (!gallery || !on || !face) {
    return (
      <Modal title="Who should sit here?" onClose={onClose} className="jn-full" bare focusDialog>
        <EmptyDesk loading={!gallery && !loadError} error={loadError} gallery={gallery} onRetry={load} onLook={() => onClose()} step={step} forChat={forChat} />
      </Modal>
    );
  }
  // The picker offers animals only. Picking the original one can give it a different tile.
  const originalFace = roleLook(aiName, gallery.faces);
  const dirty = name !== aiName || on !== (initialAi.current ?? first)
    || face.animal !== originalFace.animal;
  const jobs = firstJobs(on);
  const model = startModel(gallery.ais, on, gallery.default);
  return (
    <Modal dirtyRef={visit.dirtyRef} title="Meet your first teammate" guard={!busy && dirty} guardKind="changes" onClose={() => { if (!busy) onClose(); }} className="jn-full" bare focusDialog>
      <fieldset disabled={busy} style={{ display: "contents" }} {...(busy && { inert: "" })}>
      <div className="jn">
        <JoinStage name={name} look={face} says={says} onPat={setLine}
          plate={<NamePlate value={typed ?? aiName} was={aiName} onChange={(v) => { setTyped(v === aiName ? null : v); setLine(null); setErr(null); }} sub={problem ?? "Your first teammate"} bad={!!problem} />}>
          {step && <span className="jn-step">3 of 3</span>}
          <button type="button" className="btn jn-surprise" onClick={() => pickFace(surpriseLook(face))}><DiceIcon />Surprise me</button>
        </JoinStage>
        <section className="jn-side">
          <div className="jn-in">
            {!phone && (
              <div className="jn-head">
                <h1>Meet your first teammate</h1>
                <p className="jn-lead">Every ticket is a desk. {name} sits down at it and does the work. Keep everything as it is, or try another face.</p>
              </div>
            )}
            <FaceGrid picked={face.animal} onPick={pickFace} />
            {phone ? <p className="jn-jobs-line">{jobs.length > 1 ? "Starts every ticket, writes titles and notes, and tells you when something needs you." : "Starts every ticket."}</p> : (
              <ul className="jn-jobs">
                {jobs.map((t) => <li key={t}><CheckIcon size={14} />{t}</li>)}
              </ul>
            )}
            <RunsLine ai={on} onChange={() => setChanging(true)}>{model && `, ${model}`}{!phone && <span className="muted">. Signed in on this {machine()}.</span>}</RunsLine>
            <FormError>{err}</FormError>
          </div>
          <div className="jn-foot">
            <button type="button" className="btn primary" autoFocus disabled={busy || !!problem} onClick={() => void welcome()}>
              {busy && <span className="spinner" aria-hidden />}Welcome {name}
            </button>
          </div>
        </section>
      </div>
      </fieldset>
      {changing && (
        <AiSheet name={name} kept={[typed !== null && "name", look && "face"].filter(Boolean).join(" and ")} ais={gallery.ais} providers={providers} value={on}
          onPick={(id) => { setAi(id); if (id !== on) { setLine(null); } setChanging(false); }} onChecked={load} onClose={() => setChanging(false)} />
      )}
    </Modal>
  );
}

/** No AI signed in: the free desk and the ways to one. */
function EmptyDesk({ loading, error, gallery, onRetry, onLook, step, forChat }: {
  loading: boolean; error: string | null; gallery: TeammateGallery | null; onRetry: () => Promise<unknown>; onLook: () => void; step?: boolean; forChat?: boolean;
}) {
  const providers = useProviders();
  const saved = useSavedAvatars();
  const [getting, setGetting] = useState<ProviderId | null>(null);
  const firstBtn = useRef<HTMLButtonElement>(null);
  return (
    <div className="jn">
      <JoinStage name="" look={null} says="" plate={<span className="jn-nobody">{loading ? "…" : "Nobody here yet"}</span>}>
        {step && <span className="jn-step">3 of 3</span>}
        {!loading && !error && <p className="jn-note">This desk is free. Sign in to an agent, then add your first teammate.</p>}
      </JoinStage>
      <section className="jn-side">
        <div className="jn-in">
          {loading ? <p className="muted" role="status"><span className="spinner" aria-hidden /> Looking for the AIs on this {machine()}…</p> : error ? (
            <div className="jn-head" role="alert">
              <h1>The board didn't answer</h1>
              <p className="muted">{error}</p>
              <button type="button" className="btn" onClick={() => void onRetry()}>Try again</button>
            </div>
          ) : (
            <>
              <div className="jn-head">
                <h1>Who should sit here?</h1>
                <p className="muted">A teammate needs an AI to run on. Pick one you already pay for. One is enough.</p>
              </div>
              <ul className="jn-ais">
                {offeredAis(providers).map((id, i) => {
                  const here = aiHere(providers, gallery?.ais, id), open = getting === id;
                  return (
                    <li key={id}>
                      <div className="jn-ai-row">
                        <span className="jn-ai-t"><b>{SOFTWARE[id]}</b><small>{here ? `Found on this ${machine()}` : "Not installed yet"}</small></span>
                        <button type="button" ref={i ? undefined : firstBtn} className={`btn${!i && !getting ? " primary" : ""}`} aria-expanded={open} aria-label={`${here ? "Sign in to" : "Install"} ${SOFTWARE[id]}`}
                          onClick={() => setGetting(open ? null : id)}>{here ? "Sign in" : "Install"}</button>
                      </div>
                      {open && <GetAi id={id} installed={here} onChecked={onRetry} onClose={() => setGetting(null)} />}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          <button type="button" className="btn ghost jn-look" onClick={onLook}>{forChat ? "Not now" : "Look around the board first"}</button>
        </div>
      </section>
    </div>
  );
}
