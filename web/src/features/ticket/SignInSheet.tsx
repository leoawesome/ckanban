// "Sign in to an AI first": what each AI needs before someone can sit at a desk. Claude signs in right here (also from a
// phone); the others sign in in their own app on the Mac, so their row says how, and "Check again" looks once more.
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { noListYet, reloadProviders, useProviders } from "../../hooks/useProviders";
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { ClaudeSignInSheet } from "../claudeSignin/ClaudeSignInSheet";
import { OptionRow } from "../desk/rows";
import { aiState } from "../settings/aiSettingsText";
import { overPage } from "./CarrySheet";

export function SignInSheet({ onClose }: { onClose: () => void }) {
  const list = useProviders();
  const [claude, setClaude] = useState(false);
  if (claude) return overPage(<ClaudeSignInSheet onClose={onClose} />);
  return overPage(
    <Modal title="Sign in to an AI first" subtitle="After signing in, choose a teammate to take this ticket." className="dk-sheet" focusDialog onClose={onClose}>
      <div className="dk-sheet-body">
        {(Object.keys(AI_NAMES) as ProviderId[]).map((id) => {
          const info = list?.find((p) => p.id === id) ?? null;

          if (id === "claude") return <OptionRow key={id} title={AI_NAMES[id]} sub="Sign in here, in three steps" onPick={() => setClaude(true)} />;
          const noList = noListYet(list);
          const s = aiState(info, AI_NAMES[id], true, noList);
          return <OptionRow key={id} state="plain" title={AI_NAMES[id]} off={noList ? s.label : s.hint ?? s.label} />;
        })}
      </div>
      <div className="dk-foot"><button type="button" className="btn" onClick={reloadProviders}>Check again</button></div>
    </Modal>,
  );
}
