// "Sign in to an AI first": what each AI needs before someone can sit at a desk. Claude signs in right here (also from a
// phone); the others sign in in their own app on the Mac, so their row says how, and "Check again" looks once more.
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { reloadProviders, useProviders } from "../../hooks/useProviders";
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { ClaudeSignInSheet } from "../claudeSignin/ClaudeSignInSheet";
import { deskMate } from "../desk/desk";
import { OptionRow } from "../desk/rows";
import { aiState } from "../settings/aiSettingsText";
import { overPage } from "./CarrySheet";

export function SignInSheet({ onClose }: { onClose: () => void }) {
  const list = useProviders();
  const saved = useSavedAvatars();
  const [claude, setClaude] = useState(false);
  if (claude) return overPage(<ClaudeSignInSheet onClose={onClose} />);
  return overPage(
    <Modal title="Sign in to an AI first" subtitle="Any one of these is enough. Your message stays here until someone sits down." className="dk-sheet" focusDialog onClose={onClose}>
      <div className="dk-sheet-body">
        {(Object.keys(AI_NAMES) as ProviderId[]).map((id) => {
          const info = list?.find((p) => p.id === id) ?? null;
          const mate = deskMate(id, { saved });
          if (id === "claude") return <OptionRow key={id} mate={mate} title={AI_NAMES[id]} sub="Sign in here, in three steps" onPick={() => setClaude(true)} />;
          const s = aiState(info, AI_NAMES[id], true);
          return <OptionRow key={id} mate={mate} state="plain" title={AI_NAMES[id]} off={s.hint ?? s.label} />;
        })}
      </div>
      <div className="dk-foot"><button type="button" className="btn" onClick={reloadProviders}>Check again</button></div>
    </Modal>,
  );
}
