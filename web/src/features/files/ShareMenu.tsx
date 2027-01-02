import { splitFileName } from "../chat/filePaths";
import { dismissOnMove } from "../../hooks/menuDismiss";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { safeHref, type Ticket } from "../../lib/api";
import { ChevronDownIcon, ClipIcon, CopyIcon, DownloadIcon, FolderOpenIcon, HashIcon, LinkIcon, MoreIcon, RefreshIcon } from "../../components/icons";
import { useLayer } from "../../lib/layers";
import { MenuSheet } from "../../components/MenuSheet";
import {
  baseName, canPublish, copyFile, copyFormatted, copySource, copyText, downloadFile, isText, MARKDOWN, publishFile, revealFile,
} from "../../lib/share";
import { timeAgo } from "../../lib/time";
import { onThisMac } from "../../lib/links";
import { fileApp, machine } from "../../lib/host";

const MENU_WIDTH = 340;

/**
 * Share menu for one output file: send it as a file, paste it as text, publish a claude.ai link, or copy where it is.
 * Opens from the "Share" button above the preview or the "⋯" on a file row. The popover is fixed-positioned so the
 * file list's scroll box doesn't clip it,
 * and portalled to the body so a transformed drawer doesn't offset it.
 */
export function ShareMenu({ slug, ticket, name, text, variant, plain = false }: {
  slug: string;
  ticket: Ticket;
  /** Path relative to the outputs folder. */
  name: string;
  /** The file's text when the preview already loaded it. */
  text?: string | null;
  variant: "button" | "dots";
  /** Another button beside it is the filled one now ("Commenting"). */
  plain?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = (focusButton = true) => {
    setOpen(false);
    if (focusButton) button.current?.focus();
  };
  useLayer(() => close(), { active: open });

  useLayoutEffect(() => {
    if (!open || !button.current) return;
    const r = button.current.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const left = Math.max(8, Math.min(r.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8));
    // Open upwards only when there is clearly more room above.
    setPos(below >= 320 || below >= above
      ? { top: r.bottom + 6, left, maxHeight: below }
      : { top: Math.max(8, r.top - 6 - Math.min(above, 560)), left, maxHeight: Math.min(above, 560) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => menu.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus());
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node)) close(false);
    };
    const stop = dismissOnMove(menu, () => close(false));
    document.addEventListener("mousedown", onDown);
    return () => {
      stop();
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  const onKey = (e: React.KeyboardEvent) => {
    const list = [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => list[(i + list.length) % list.length]?.focus();
    if (e.key === "ArrowDown") { e.preventDefault(); go(at + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); go(at - 1); }
  };
  const pick = (fn: () => unknown) => () => { close(false); fn(); };

  const local = onThisMac();
  const where = local ? "" : ` on your ${machine()}`;
  const id = ticket.id;
  const job = ticket.shareJobs?.find((j) => j.file === name);
  const link = ticket.shareLinks?.find((l) => l.file === name);
  const publishing = job?.state === "publishing";
  const path = ticket.outputDir ? `${ticket.outputDir}/${name}` : name;
  const fileStart = path.lastIndexOf("/") + 1;
  const { stem, tail } = splitFileName(path.slice(fileStart));
  const textFile = isText(name);

  return (
    <div className={`share-wrap ${variant}`} ref={root} onClick={(e) => e.stopPropagation()}>
      {variant === "button" ? (
        <button ref={button} className={`btn${plain ? "" : " primary"} small share-btn`} aria-haspopup="menu" aria-expanded={open}
          onClick={() => (open ? close() : setOpen(true))}>
          Share <ChevronDownIcon size={12} />
        </button>
      ) : (
        <button ref={button} className={`icon-btn share-dots${open ? " on" : ""}`} aria-haspopup="menu" aria-expanded={open}
          aria-label={`Share ${baseName(name)}`} title="Share" onClick={() => (open ? close() : setOpen(true))}>
          <MoreIcon size={14} />
        </button>
      )}
      {open && createPortal(
        <MenuSheet onClose={() => close(false)}>
          <div className="share-menu" role="menu" aria-label={`Share ${baseName(name)}`} ref={menu} onKeyDown={onKey}
            style={pos ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : { visibility: "hidden" }}>
            {local && <div className="menu-heading">Send as file</div>}
            {local && ticket.canCopyFile && (
              <button role="menuitem" className="menu-item" onClick={pick(() => copyFile(slug, id, name))}>
                <span className="menu-icon" aria-hidden><ClipIcon size={14} /></span>
                <span className="menu-label">Copy file<small>Paste into Slack, email or Finder with ⌘V</small></span>
              </button>
            )}
            <button role="menuitem" className="menu-item" onClick={pick(() => downloadFile(slug, id, name))}>
              <span className="menu-icon" aria-hidden><DownloadIcon size={14} /></span>
              <span className="menu-label">Download</span>
            </button>
            {local && (
              <button role="menuitem" className="menu-item" onClick={pick(() => revealFile(slug, id, name))}>
                <span className="menu-icon" aria-hidden><FolderOpenIcon size={14} /></span>
                <span className="menu-label">Show in {fileApp()}</span>
              </button>
            )}

            {textFile && (
              <>
                <div className="menu-heading">Paste as text</div>
                {canPublish(name) && (
                  <button role="menuitem" className="menu-item" onClick={pick(() => copyFormatted(slug, id, name, text))}>
                    <span className="menu-icon" aria-hidden><CopyIcon size={14} /></span>
                    <span className="menu-label">Copy formatted<small>Slack, Notion, Docs keep headings and lists</small></span>
                  </button>
                )}
                <button role="menuitem" className="menu-item" onClick={pick(() => copySource(slug, id, name, text))}>
                  <span className="menu-icon" aria-hidden><HashIcon size={14} /></span>
                  <span className="menu-label">{MARKDOWN.test(name) ? "Copy markdown" : "Copy source"}</span>
                </button>
              </>
            )}

            {canPublish(name) && (
              <>
                <div className="menu-heading">Link</div>
                {publishing ? (
                  <button role="menuitem" className="menu-item" disabled>
                    <span className="menu-icon" aria-hidden><span className="spinner" /></span>
                    <span className="menu-label">Publishing…<small>About 1-2 min. You can close this menu.</small></span>
                  </button>
                ) : !link && (
                  <button role="menuitem" className="menu-item" onClick={pick(() => publishFile(slug, id, name))}>
                    <span className="menu-icon" aria-hidden><LinkIcon size={14} /></span>
                    <span className="menu-label">{job?.state === "failed" ? "Try publishing again" : "Publish share link"}<small>claude.ai page anyone with the link can open</small></span>
                  </button>
                )}
                {job?.state === "failed" && <div className="share-error" role="alert">{job.error ?? "Publishing failed"}</div>}
                {link && (
                  <div className="share-link">
                    <span className="share-link-url">
                      <span className="muted small">Published {timeAgo(link.at)}:</span>
                      <a href={safeHref(link.url)} target="_blank" rel="noreferrer" title={link.url}>{link.url.replace(/^https:\/\//, "")}</a>
                    </span>
                    <button role="menuitem" className="btn small" onClick={pick(() => copyText(link.url, "Link copied"))}><CopyIcon size={12} /> Copy</button>
                    <button role="menuitem" className="btn small" disabled={publishing} title="Republish the current file to the same link"
                      onClick={pick(() => publishFile(slug, id, name))}><RefreshIcon size={12} /> Update</button>
                  </div>
                )}
              </>
            )}

            <div className="menu-heading">Location{where}</div>
            <div className="share-path">
              <span className="sr-only">File location{where}: {path}</span>
              <span className="cut-path" title={path} aria-hidden="true" onCopy={(e) => {
                // Copy one path even when the browser inserts line breaks between flex items.
                e.preventDefault();
                e.clipboardData.setData("text/plain", path);
              }}>
                {fileStart > 0 && <span className="cut-dir">{path.slice(0, fileStart)}</span>}
                <span className="cut-file"><span className="cut-stem">{stem}</span><span className="cut-tail">{tail}</span></span>
              </span>
              <button role="menuitem" className="btn small" onClick={pick(() => copyText(path, "Path copied"))}>Copy</button>
            </div>
          </div>
        </MenuSheet>,
        document.body,
      )}
    </div>
  );
}
