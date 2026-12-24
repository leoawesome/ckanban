import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Ticket } from "../../lib/api";
import { afterBackSteps } from "../../app/backEntry";
import { useLayer } from "../../lib/layers";
import { MenuSheet } from "../../components/MenuSheet";
import { columnName, moreFilesText, sameFilesChipText, sameFilesHint, sameFilesOthers, sameFilesTitle, sameFilesWhy } from "./sameFiles";

const MENU_WIDTH = 360;

/**
 * "Same files as N tickets" on a card (and in the ticket panel): another run editing the board's one shared
 * folder at the same time has edited some of the same files (`ticket.sameFiles`, worked out by the board in the
 * background; copies of the folder never show it). A click opens who and
 * which files, as a popover on a computer and a bottom sheet on a phone, like the follow-up chip's menu.
 */
export function SameFilesChip({ ticket, onOpenTicket, disabled }: {
  ticket: Pick<Ticket, "id" | "status" | "sameFiles">; onOpenTicket?: (id: string) => void; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  useLayer(close, { active: open });
  const others = sameFilesOthers(ticket);

  // Below the chip if it fits, else above, else as high as it fits (it scrolls inside).
  useLayoutEffect(() => {
    if (!open || !button.current || !menu.current) return;
    const r = button.current.getBoundingClientRect();
    const width = Math.min(MENU_WIDTH, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const h = Math.min(menu.current.offsetHeight, window.innerHeight - 16);
    const top = r.bottom + 6 + h <= window.innerHeight - 8 ? r.bottom + 6
      : r.top - 6 - h >= 8 ? r.top - 6 - h
      : Math.max(8, window.innerHeight - 8 - h);
    setPos({ top, left });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!button.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node)) close();
    };
    const onScroll = (e: Event) => {
      if (!menu.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [open]);

  // Keyboard: focus moves into the popover when it opens (its main button), and back to the chip when it closes.
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>(".sf-row .btn.primary")?.focus({ preventScroll: true });
    const chip = button.current;
    return () => { if (!document.activeElement || document.activeElement === document.body || menu.current?.contains(document.activeElement)) chip?.focus({ preventScroll: true }); };
  }, [open]);

  // The warning went away (a ticket landed or moved on) while the popover was open.
  useEffect(() => { if (!others.length) setOpen(false); }, [others.length]);
  if (!others.length) return null;
  const openOther = (id: string) => (e: React.MouseEvent) => {
    e.stopPropagation();
    close();
    afterBackSteps(() => onOpenTicket?.(id));
  };
  return (
    <>
      <button ref={button} type="button" className="badge same-files" aria-haspopup="dialog" aria-expanded={open} disabled={disabled}
        title={sameFilesHint()}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }} onKeyDown={(e) => e.stopPropagation()}>
        <span className="same-files-mark" aria-hidden>!</span>{sameFilesChipText(others.length)}
      </button>
      {open && createPortal(
        <MenuSheet onClose={close}>
          <div className="same-files-menu" role="dialog" aria-label={sameFilesTitle(others.length)} ref={menu} onClick={(e) => e.stopPropagation()}
            style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden" }}>
            <h3>{sameFilesTitle(others.length)}</h3>
            {others.map((o) => (
              <section key={o.id} className="sf-other">
                <div className="sf-head">
                  <span className="sf-title" title={o.title}>{o.title}</span>
                  <span className="sf-col">{columnName(o.status)}</span>
                </div>
                <ul className="sf-files">
                  {o.files.map((f) => <li key={f} title={f}>{f}</li>)}
                  {moreFilesText(o.moreFiles) && <li className="sf-more">{moreFilesText(o.moreFiles)}</li>}
                </ul>
                {others.length > 1 && onOpenTicket && (
                  <button type="button" className="btn small sf-open-one" onClick={openOther(o.id)}>Open this ticket</button>
                )}
              </section>
            ))}
            <p className="sf-why">{sameFilesWhy()}</p>
            <div className="sf-row">
              {others.length === 1 && onOpenTicket && (
                <button type="button" className="btn small" onClick={openOther(others[0].id)}>Open that ticket</button>
              )}
              <button type="button" className="btn primary small" onClick={(e) => { e.stopPropagation(); close(); }}>Got it</button>
            </div>
          </div>
        </MenuSheet>,
        document.body,
      )}
    </>
  );
}
