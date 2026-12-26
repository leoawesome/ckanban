import type { PageChat, RunsOn } from "../../lib/api";
import { modelOnly } from "../chat/guestText";
import { runsOnText } from "../team/teamPageText";

/** The model in Team's words, without the AI's name and the effort: "Opus 5.6", "Codex default". "" while the server is
 *  one from before it said so. */
export const modelWords = (r: RunsOn | null | undefined) => r ? runsOnText({ ...r, modelLabel: modelOnly(r.modelLabel, r.ai) || null, effort: null }) : "";

/** The title of a model nobody chose for the teammate: another default changes it. */
export const defaultTitle = (r: PageChat["runsOn"]) => r?.modelDefault ? "The default now" : undefined;
