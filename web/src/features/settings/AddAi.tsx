// "Add an AI": the AIs that aren't in "Your AIs", each ready to add, or with the steps to install it or sign in
// (`GetAi`). One whose steps are open is added by itself once it works.
import { useEffect, useRef, useState } from "react";
import { FormError } from "../../components/formParts";
import { Modal } from "../../components/Modal";
import { api } from "../../lib/api";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { providerInfo } from "../../hooks/useProviders";
import { machine } from "../../lib/host";
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { GetAi } from "../joining/GetAi";

/** Installed, and as far as the board knows signed in. */
const works = (p: ProviderInfo | null): boolean => !!p?.installed && p.signedIn !== false;

export function AddAi({ slug, list, ais, onAdded, onClose }: {
  slug: string;
  list: ProviderInfo[] | null;
  /** The AIs to add. */
  ais: ProviderId[];
  onAdded: (a: { ai: ProviderId; name: string; hasTeammate: boolean }) => void;
  onClose: () => void;
}) {
  const [getting, setGetting] = useState<ProviderId | null>(null);
  const [busy, setBusy] = useState<ProviderId | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const adding = useRef(false);
  const add = async (ai: ProviderId) => {
    if (adding.current) return;
    adding.current = true;
    setBusy(ai);
    setErr(null);
    try {
      onAdded((await api.addAi(slug, ai)).added);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(null);
      adding.current = false;
    }
  };
  const ready = !!getting && works(providerInfo(list, getting));
  useEffect(() => { if (getting && ready) void add(getting); }, [getting, ready]);
  return (
    <Modal title="Add an AI" onClose={onClose} className="tp-sheet" focusDialog>
      {!ais.length && <p className="tp-sub">You have every AI the board can work with.</p>}
      <div className="tp-gives">
        {ais.map((id) => {
          const p = providerInfo(list, id), here = !!p?.installed, ok = works(p), open = getting === id && !ok;
          return (
            <div key={id} className="jn-ai">
              <div className="tp-give">
                <span className="tp-ln-n"><span className="tp-ln-t">{AI_NAMES[id]}</span>
                  <small>{ok ? `${p!.signedIn ? "Signed in" : "Installed"} on this ${machine()}` : here ? "Not signed in" : "Not installed yet"}</small></span>
                {ok ? <button type="button" className={`btn${ais.find((x) => works(providerInfo(list, x))) === id ? " primary" : ""}`} disabled={!!busy} aria-label={`Add ${AI_NAMES[id]}`} onClick={() => void add(id)}>{busy === id ? "Adding…" : "Add"}</button>
                  : !open && <button type="button" className="btn" aria-label={`${here ? "Sign in to" : "Install"} ${AI_NAMES[id]}`} onClick={() => setGetting(id)}>{here ? "Sign in" : "Install"}</button>}
              </div>
              {open && <GetAi id={id} installed={here} then="Come back here. It is added once you are signed in." onChecked={async () => {}} onClose={() => setGetting(null)} />}
            </div>
          );
        })}
      </div>
      <FormError>{err}</FormError>
    </Modal>
  );
}
