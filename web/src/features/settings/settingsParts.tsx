// Building blocks of the Board settings window's sections: a titled group box, a row (label and help on the left, the
// control on the right; on a phone the control goes under its label, except a switch), a switch row and a number box
// with its unit. Styles: `.bset-*` in styles.css.
import { useEffect, useId, useState, type ReactNode } from "react";
import { ChevronRightIcon } from "../../components/icons";

/** A group: its small heading (with an optional action on the right), then its rows in one box on --surface. */
export function Group({ title, action, off, offNote, foot, plain, children }: {
  title: string;
  action?: ReactNode;
  /** Dimmed, with offNote above its box (its settings are kept, but not used now). */
  off?: boolean;
  offNote?: string;
  foot?: ReactNode;
  /** Children draw their own boxes (the AI cards). */
  plain?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className={`bset-grp${off ? " off" : ""}`} aria-labelledby={id}>
      <div className="bset-grp-head"><h4 id={id}>{title}</h4>{action}</div>
      {off && offNote && <div className="bset-grp-off">{offNote}</div>}
      {plain ? children : <div className="bset-grp-box">{children}</div>}
      {foot && <div className="bset-grp-foot">{foot}</div>}
    </section>
  );
}

/** Settings few boards change, closed under one line that says what is inside. `holds`: something in it differs from the
 *  default, or needs fixing; the fold opens by itself when that starts, and closes only by hand. */
export function Fold({ title, inside, error, holds, children }: {
  title: string;
  inside: string;
  /** What needs fixing in it, in place of `inside`. */
  error?: string | null;
  holds: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(holds);
  const wrong = !!error;
  useEffect(() => { if (holds || wrong) setOpen(true); }, [holds, wrong]);
  return (
    <section className="bset-grp bset-fold" aria-labelledby={`${id}-t`}>
      <div className="bset-grp-box">
        <h4>
          <button type="button" className="bset-fold-head" aria-expanded={open} aria-controls={open ? `${id}-in` : undefined}
            aria-labelledby={`${id}-t`} aria-describedby={`${id}-h`} onClick={() => setOpen((v) => !v)}>
            <span className="bset-row-text">
              <span id={`${id}-t`} className="bset-row-label">{title}</span>
              <span id={`${id}-h`} className={error ? "field-error" : "bset-row-help"}>{error || inside}</span>
            </span>
            <ChevronRightIcon size={16} className="icon bset-fold-chev" aria-hidden />
          </button>
        </h4>
      </div>
      {open && <div id={`${id}-in`} className="bset-fold-body">{children}</div>}
    </section>
  );
}

/** The ids a row's control points at: its label and its help (aria-labelledby / aria-describedby). */
export interface RowIds { label: string; help: string }

/** A row. `stack`: the control sits under the label at full width (paths, commands, lists). children may be a function
 *  that gets the row's ids, for controls that aren't a plain <input> (Select, unit boxes). */
export function Row({ label, help, error, stack, htmlFor, children }: {
  label: ReactNode;
  help?: ReactNode;
  /** Shown in place of the help, in red. */
  error?: string | null;
  stack?: boolean;
  htmlFor?: string;
  children: ReactNode | ((ids: RowIds) => ReactNode);
}) {
  const id = useId();
  const ids = { label: `${id}-l`, help: `${id}-h` };
  return (
    <div className={`bset-row${stack ? " stack" : ""}`}>
      <div className="bset-row-text">
        {htmlFor ? <label id={ids.label} className="bset-row-label" htmlFor={htmlFor}>{label}</label> : <span id={ids.label} className="bset-row-label">{label}</span>}
        {error ? <span id={ids.help} className="field-error">{error}</span> : help ? <span id={ids.help} className="bset-row-help">{help}</span> : null}
      </div>
      <div className="bset-row-ctl">{typeof children === "function" ? children(ids) : children}</div>
    </div>
  );
}

/** A row whose control is a switch, on the right in every width; the whole row toggles it. */
export function SwitchRow({ label, help, checked, onChange, disabled, title }: {
  label: ReactNode;
  help?: ReactNode;
  checked: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  title?: string;
}) {
  const id = useId();
  return (
    <label className={`bset-row sw${disabled ? " disabled" : ""}`} title={title}>
      <span className="bset-row-text">
        <span id={`${id}-l`} className="bset-row-label">{label}</span>
        {help && <span id={`${id}-h`} className="bset-row-help">{help}</span>}
      </span>
      <input type="checkbox" role="switch" className="switch" checked={checked} disabled={disabled}
        aria-labelledby={`${id}-l`} aria-describedby={help ? `${id}-h` : undefined} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

/** A number box with its unit beside it ("$" before, "lines" after). */
export function UnitInput({ value, onChange, before, after, placeholder, inputMode = "numeric", ids, invalid }: {
  value: string;
  onChange: (v: string) => void;
  before?: string;
  after?: string;
  placeholder?: string;
  inputMode?: "numeric" | "decimal";
  ids: RowIds;
  invalid?: boolean;
}) {
  return (
    <span className={`bset-unit${invalid ? " invalid" : ""}`}>
      {before && <span className="bset-unit-mark" id={`${ids.label}-b`}>{before}</span>}
      <input inputMode={inputMode} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
        aria-labelledby={[ids.label, before && `${ids.label}-b`, after && `${ids.label}-a`].filter(Boolean).join(" ")}
        aria-describedby={ids.help} aria-invalid={invalid || undefined} />
      {after && <span className="bset-unit-mark" id={`${ids.label}-a`}>{after}</span>}
    </span>
  );
}

/** Small action in a group's heading (Check again, Detect again, Reset to defaults). */
export function HeadAction({ onClick, disabled, icon, children }: { onClick: () => void; disabled?: boolean; icon?: ReactNode; children: ReactNode }) {
  return <button type="button" className="bset-link" onClick={onClick} disabled={disabled}>{icon}{children}</button>;
}
