import { copy, type Profile } from "../lib/api";
import { CheckIcon, CopyIcon } from "../components/icons";
import { KeyHint } from "../components/KeyHint";
import { Select } from "../components/Select";
import { toast } from "../components/toast";
import { avatarColor, avatarLetter } from "../features/avatar/avatar";
import { ALL_BOARDS, useBoardCounts } from "../features/schedules/boards";
import { boardNeedLabel, tildePath } from "./appState";

/**
 * The top bar's board dropdown, the only one in the app. While the Schedules page is open (`routines`) it also lists
 * "All boards" first and each board's number of items for the open tab. The Chat page is always about all boards, without
 * numbers; a pick there goes to that board.
 */
export function BoardPicker({ boards, current, needYou, routines, onPick, onPickAll, onNew }: {
  boards: Profile[];
  current: string | null;
  needYou: Map<string, number>;
  /** The Schedules page's open tab (null on the Chat page), and whether it shows every board; null on every other page. */
  routines: { tab: "schedules" | "automations" | null; all: boolean } | null;
  onPick: (slug: string) => void;
  onPickAll: () => void;
  onNew: () => void;
}) {
  const counts = useBoardCounts(!routines?.tab ? null : routines.tab === "schedules" ? "schedules" : "loops");
  const profile = boards.find((p) => p.slug === current);
  const count = (slug: string) => {
    if (!routines || !counts) return null;
    const b = counts.boards.find((x) => x.slug === slug);
    const n = slug === ALL_BOARDS ? counts.total : b?.total;
    return <span className="profile-count">{b?.error ? "can't read" : n || "none"}<span className="sr-only"> {routines.tab}</span></span>;
  };
  return (
    <Select
      className="profile-select"
      ariaLabel="Board"
      value={routines?.all ? ALL_BOARDS : current ?? ""}
      onChange={(to) => (to === ALL_BOARDS ? onPickAll() : onPick(to))}
      menuClassName="profile-menu"
      menuMaxHeight={440}
      options={[
        ...(routines ? [{ value: ALL_BOARDS, label: "All boards" }] : []),
        ...boards.map((p, i) => ({
          value: p.slug, label: p.name, hint: tildePath(p.path),
          // A thin line after All boards, and before the first Less used board (the list is main boards first).
          dividerBefore: i ? !!p.lessUsed && !boards[i - 1].lessUsed : !!routines,
        })),
      ]}
      renderOption={(o, selected) => (
        <>
          {o.value !== ALL_BOARDS && <span className="profile-avatar" style={{ background: avatarColor(o.value) }} aria-hidden>{avatarLetter(String(o.label))}</span>}
          <span className="profile-body">
            <span className="profile-row">
              <span className="profile-name">{o.label}</span>
              {!!needYou.get(o.value) && <span className="need-chip">{boardNeedLabel(needYou.get(o.value))}</span>}
            </span>
            {o.hint && <span className="profile-path" title={boards.find((p) => p.slug === o.value)?.path}>{o.hint}</span>}
          </span>
          {count(o.value)}
          <span className="profile-check" aria-hidden>{selected && <CheckIcon size={14} />}</span>
        </>
      )}
      renderValue={() => (routines?.all ? "All boards" : profile?.name ?? "Boards")}
      badge={<KeyHint keys="⌘B" />}
      footer={[
        ...(profile ? [{
          label: "Copy folder path",
          icon: <CopyIcon size={12} />,
          onSelect: () => { copy(profile.path).then(() => toast(<>Copied <code>{tildePath(profile.path)}</code></>, { tone: "ok" })); },
        }] : []),
        { label: "New board…", onSelect: onNew },
      ]}
    />
  );
}
