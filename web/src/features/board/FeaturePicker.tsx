import { SelectChevron } from "../../components/Select";
import { featureChoices, type FeatureMaker, type SavedFeature } from "./featureChoices";
import type { FeatureTicket } from "../family/family";

/**
 * "Its own card" or a feature (a main ticket or one of its groups) a schedule's runs or an automation's new tickets go
 * into as tasks. Shared by the Schedules and Automations windows; each puts its own label and help around it.
 */
export function FeaturePicker({ tickets, value, saved, onChange, maker, ariaLabel }: {
  tickets: FeatureTicket[];
  value: string;
  /** What it was saved with; it stays in the list after another pick. */
  saved?: SavedFeature;
  onChange: (v: string) => void;
  maker: FeatureMaker;
  ariaLabel?: string;
}) {
  return (
    <span className="feature-pick">
      <select className="feature-picker" value={value} onChange={(e) => onChange(e.target.value)} aria-label={ariaLabel}>
        <option value="">Its own card</option>
        {featureChoices(tickets, value, maker, saved).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <SelectChevron />
    </span>
  );
}
