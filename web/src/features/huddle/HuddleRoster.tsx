import { useEffect, useState } from "react";
import { api, type Huddle, type HuddleMode, type HuddlePreset, type HuddleTemplate, type RosterEntry, type Ticket } from "../../lib/api";
import { Select } from "../../components/Select";
import { TOPIC_MAX } from "../team/squadText";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { applyProposedTemplate, applyTemplate, DEFAULT_MAX, draftError, draftSize, budgetText, rosterDraft, rowHandle, MODE_LABEL, type Draft } from "./huddleText";

export type RosterRow = RosterEntry & { key: string };
export type RosterDraft = Draft<RosterEntry, HuddleMode>;
export { applyProposedTemplate, applyTemplate, DEFAULT_MAX, draftError, draftSize, rosterDraft, rowHandle };

/** The board's teammates (null while loading); a new `reload` value fetches them again. */
export function usePresets(slug: string, reload: unknown = 0): HuddlePreset[] | null {
  const { presets, failed } = usePresetsState(slug, reload);
  return presets ?? (failed ? [] : null);
}

/** `usePresets` for a form that says when they couldn't load: `presets` stays null then, so nobody is taken for gone. */
export function usePresetsState(slug: string, reload: unknown = 0): { presets: HuddlePreset[] | null; failed: boolean } {
  const { value, failed } = useBoardLoad(slug, reload, api.huddlePresets);
  return { presets: value, failed };
}

/** One board's data for a form (`load(slug)`; null while it loads). A reload that fails keeps what this board showed;
 * another board never shows this one's. */
export function useBoardLoad<T>(slug: string, reload: unknown, load: (slug: string) => Promise<T>): { value: T | null; failed: boolean } {
  const [s, setS] = useState<{ slug: string; value: T | null; failed: boolean }>({ slug, value: null, failed: false });
  useEffect(() => {
    let live = true;
    load(slug).then(
      (value) => live && setS({ slug, value, failed: false }),
      () => live && setS((x) => ({ slug, value: x.slug === slug ? x.value : null, failed: true })),
    );
    return () => {
      live = false;
    };
  }, [slug, reload]);
  return s.slug === slug ? { value: s.value, failed: s.failed } : { value: null, failed: false };
}

/** The board's squads (saved huddles; null while loading). */
export function useTemplates(slug: string): HuddleTemplate[] | null {
  const [templates, setTemplates] = useState<HuddleTemplate[] | null>(null);
  useEffect(() => {
    let live = true;
    api.huddleTemplates(slug).then((t) => live && setTemplates(t), () => live && setTemplates([]));
    return () => {
      live = false;
    };
  }, [slug]);
  return templates;
}

/** Start the huddle a draft describes: create it (with its squad's rules and the topic), invite the tickets, set @main's mode. */
export async function startFromDraft(slug: string, ticketId: string, d: RosterDraft, topic?: string): Promise<Huddle> {
  // No per-seat model (each teammate runs on its own AI and model) and no `fill` (the server works it out again).
  const roster = d.rows.map(({ key: _k, model: _m, fill: _f, ...e }) => ({ ...e, ...(e.focus?.trim() ? { focus: e.focus.trim() } : { focus: undefined }) }));
  let h = await api.startHuddle(slug, ticketId, roster, undefined, d.maxCostUsd, d.template ?? undefined, topic, d.ownerHosts);
  for (const t of d.invites) await api.inviteToHuddle(slug, h.id, t);
  const main = h.participants.find((p) => p.handle === "main");
  if (d.mainMode && main && main.mode !== d.mainMode) h = await api.setHuddleMode(slug, h.id, "main", d.mainMode);
  return h;
}

/** A squad's rules in one line: "2 rounds · budget about 9% ($20) · report format" (`rate`: usePlanRate()). */
export const templateRules = (t: HuddleTemplate, rate: number | null) =>
  [t.rounds && `${t.rounds} round${t.rounds === 1 ? "" : "s"}`, t.maxCostUsd && `budget ${budgetText(t.maxCostUsd, rate)}`, t.report && "report format"].filter(Boolean).join(" · ");

/** Start from a squad: fills in its people and budget; its rules become the huddle's pinned brief. */
export function SquadPicker({ templates, draft, setDraft, disabled, quiet }: {
  templates: HuddleTemplate[] | null;
  draft: RosterDraft;
  setDraft: (d: RosterDraft) => void;
  disabled?: boolean;
  /** No description line under the picker (the start screen shows the squad's people instead). */
  quiet?: boolean;
}) {
  const rate = usePlanRate();
  if (!templates?.length) return null;
  const cur = templates.find((t) => t.name === draft.template);
  return (
    <div className="roster-template">
      <Select ariaLabel="Squad" className="roster-select" value={draft.template ?? ""}
        renderValue={() => (cur ? `Squad: ${cur.label}` : "No squad")}
        options={[{ value: "", label: "No squad", hint: "pick people yourself" },
          ...templates.map((t) => ({ value: t.name, label: t.label, hint: `${t.roster.length} ${t.roster.length === 1 ? "person" : "people"}${templateRules(t, rate) ? ` · ${templateRules(t, rate)}` : ""}` }))]}
        onChange={(v) => !disabled && setDraft(applyTemplate(draft, templates.find((t) => t.name === v) ?? null))} />
      {cur && !quiet && (
        <span className="muted small" title={cur.report ? `Report format: ${cur.report}` : undefined}>
          {cur.description}{templateRules(cur, rate) ? ` (${templateRules(cur, rate)}; the rules become the huddle's pinned brief)` : ""}
        </span>
      )}
    </div>
  );
}

/** "Topic for this huddle": what this run of a squad works on, filled in from the ticket (mockup c-start-topic). */
export function TopicBox({ value, onChange, filled, disabled }: { value: string; onChange: (v: string) => void; filled: "ticket" | "claude"; disabled?: boolean }) {
  return (
    <label className="topic-box">
      <span className="topic-label">Topic for this huddle</span>
      <textarea rows={4} value={value} maxLength={TOPIC_MAX} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
      <span className="topic-note">
        {filled === "ticket" ? "Filled in from this ticket." : "Written for this ticket."} Whoever runs the huddle posts it as the starting position, then runs the squad's rules.
      </span>
    </label>
  );
}

export const MODE_OPTIONS = [
  { value: "tagged" as const, label: MODE_LABEL.tagged, hint: "sleeps until someone @mentions it" },
  { value: "monitor" as const, label: MODE_LABEL.monitor, hint: "gets every message" },
];
