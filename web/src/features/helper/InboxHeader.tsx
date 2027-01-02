import { useState } from "react";
import { Modal } from "../../components/Modal";
import { LoadState } from "../../components/formParts";
import { useTeammates } from "../../hooks/useTeammates";
import { ChevronDownIcon, SearchIcon } from "../../components/icons";
import { api, type Teammates } from "../../lib/api";
import { JobSheet } from "../team/TeamSheets";
import { AlertsMateFace } from "./AlertsMate";
import { clock, dayLabel, helperApi, setHelperStatus, type HelperStatus } from "./helper";

const TITLE = "Who watches your alerts?";

function checked(at: string | null) {
  if (!at) return "No checks yet.";
  const day = dayLabel(at);
  return `Checked${day === "Today" ? "" : " " + day} at ${clock(at)}.`;
}

export function InboxHeader({ status, slug, team, total, search }: {
  status: HelperStatus | null;
  slug: string | null;
  team: Teammates | null;
  total: number | null;
  search: () => void;
}) {
  const [open, setOpen] = useState(false);
  const by = status?.on ? status.by : null;
  // Chat can be the only page at setup. Its home has the same jobs as Team.
  const home = useTeammates(open && !team ? slug : null);
  const roster = team ?? home.mates;
  const job = roster?.jobs?.find(j => j.kind === "alerts");
  const change = !!(status?.on && slug);
  const watching = by && !status?.paused && !status?.problem ? `${by.label || by.name} is watching` : "";
  const count = total === null ? "" : total ? `${total} need${total === 1 ? "s" : ""} you on all boards` : "Nothing needs you";
  const identity = <>
    {by && <AlertsMateFace name={by.name} size={32} />}
    <span className="phone-title"><b>Inbox</b>
      {(watching || count) && <small className="inbox-summary">
        {watching && <span>{watching}</span>}
        {change && <ChevronDownIcon size={12} aria-hidden />}
        {watching && count && <span> · </span>}
        {count && <span className="inbox-count">{count}</span>}
      </small>}
    </span>
  </>;
  return <>
    {change ? <button className="inbox-watcher" type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>{identity}</button> : identity}
    <button className="icon-btn" type="button" aria-label="Search tickets and actions" onClick={search}><SearchIcon size={20} aria-hidden /></button>
    {open && change && slug && status && (!roster || !job ?
      <Modal title={TITLE} onClose={() => setOpen(false)} className="tp-sheet">
        {roster ? <p role="alert">The alerts job isn’t available.</p> : <LoadState error={home.error} onRetry={home.retry} />}
      </Modal> :
      <JobSheet title={TITLE} job={{ ...job, who: by?.name ?? job.who, note: `${checked(status.lastCheckAt)} Your tickets stay with whoever does them.` }}
        mates={roster.teammates} onClose={() => setOpen(false)} onPick={async name => {
          await api.setJobs(slug, { alerts: name });
          try {
            setHelperStatus(await helperApi.status());
          } catch {
            throw Error("Saved, but couldn’t refresh who watches your alerts. Reload to check.");
          }
          setOpen(false);
        }} />)}
  </>;
}
