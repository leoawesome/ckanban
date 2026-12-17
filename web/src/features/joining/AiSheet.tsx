// "What does Claude run on?": one tap picks the AI a first teammate runs on. One that can't run yet says why and shows
// the way to get it; the model and effort are the AI's own, to change later on the teammate's page.
import { useState } from "react";
import { CheckIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import type { TeamAi } from "../../lib/api/types/huddle";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { machine } from "../../lib/host";
import { PROVIDERS, type ProviderId } from "../../lib/models";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { OptionRow } from "../desk/rows";
import { aiOf, defaultModel, modelName } from "../team/runsOn";
import { GetAi, aiHere } from "./GetAi";
import { SOFTWARE } from "./joinText";

/** The model a new teammate on this AI starts with, by name; null when the AI names none. */
export const startModel = (ais: TeamAi[] | null | undefined, id: ProviderId, board?: { provider: ProviderId; model: string | null } | null): string | null => {
  const ai = aiOf(ais, id), m = (board?.provider === id ? board.model : null) ?? defaultModel(ai)?.id;
  return m ? modelName(ai, m, id) : null;
};

export function AiSheet({ name, kept, ais, providers, value, onPick, onChecked, onClose }: {
  name: string;
  /** What the user already chose and keeps: "name", "face" or "name and face"; "" for nothing. */
  kept: string;
  ais: TeamAi[];
  providers: ProviderInfo[] | null;
  value: ProviderId;
  onPick: (id: ProviderId) => void;
  /** Signed in or installed from here: read the AIs again. */
  onChecked: () => Promise<unknown>;
  onClose: () => void;
}) {
  const saved = useSavedAvatars();
  const [getting, setGetting] = useState<ProviderId | null>(null);
  return (
    <Modal title={`What does ${name} run on?`} onClose={onClose} className="jn-sheet">
      <div className="jn-sheet-in">
        {kept && <p className="muted">The {kept} you picked will stay.</p>}
        {PROVIDERS.map((id) => {
          const ready = !!aiOf(ais, id)?.ready, here = aiHere(providers, ais, id);
          const model = startModel(ais, id);
          return (
            <div key={id} className="jn-ai">
              <OptionRow mate={deskMate(id, { saved })} title={SOFTWARE[id]}
                sub={ready ? `${model ? `${model}. ` : ""}Signed in on this ${machine()}.` : here ? "Not signed in" : "Not installed yet"}
                right={id === value ? <><CheckIcon size={16} /><span className="sr-only">Picked</span></> : ready ? null : <span className="jn-link">{here ? "Sign in" : "Install"}</span>}
                onPick={() => (ready ? onPick(id) : setGetting(getting === id ? null : id))} />
              {getting === id && !ready && <GetAi id={id} installed={here} onChecked={onChecked} onClose={() => setGetting(null)} />}
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
