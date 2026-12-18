import { useEffect, useState } from "react";
import { copy } from "../../lib/api";
import { CheckIcon, CopyIcon } from "../../components/icons";

function CopyRow({ value, label }: { value: string; label: string }) {
  const [feedback, setFeedback] = useState<{ message: string } | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);

  return (
    <div className="ticket-copy-row">
      <code>{value}</code>
      <button className="btn small" type="button" aria-label={label}
        onClick={async () => setFeedback({ message: await copy(value) ? "Copied" : "Copy failed" })}>
        {feedback?.message !== "Copy failed" && <span aria-hidden>{feedback ? <CheckIcon size={14} /> : <CopyIcon size={14} />}</span>}
        <span role="status">{feedback?.message ?? label}</span>
      </button>
    </div>
  );
}

export function TicketWorkDetails({ id, branch }: { id?: string; branch?: string | null }) {
  return (
    <div className="ticket-work-details">
      {id && <CopyRow value={id} label="Copy ID" />}
      {branch && <details>
        <summary>Work details</summary>
        <CopyRow key={branch} value={branch} label="Copy name" />
      </details>}
    </div>
  );
}
