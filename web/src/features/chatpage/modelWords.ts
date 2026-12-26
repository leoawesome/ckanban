import type { RunsOn } from "../../lib/api";
import { modelOnly } from "../chat/guestText";
import { runsOnText } from "../team/teamPageText";

/** The model in Team's words, without the AI's name and the effort: "Opus 5.6", "Codex default". "" while the server is
 *  one from before it said so. */
export const modelWords = (r: RunsOn | null | undefined) => r ? runsOnText({ ...r, modelLabel: modelOnly(r.modelLabel, r.ai) || null, effort: null }) : "";
