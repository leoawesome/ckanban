import hljs from "highlight.js/lib/common";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, copy, type FileContent, type FileEntry } from "../../lib/api";
import {
  CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, CopyIcon, ExternalIcon, FileCodeIcon, FileIcon, FileImageIcon,
  FileTextIcon, FolderIcon, FolderOpenIcon,
} from "../../components/icons";
import { useBackEntry } from "../../app/backEntry";
import { useLayer } from "../../lib/layers";
import { useLoadAgain } from "../../hooks/useLoadAgain";
import { tapFailed } from "../../components/tapFailed";

/** Not here yet, or not at all. A new try keeps the last one's error (see `LoadNote`). */
type Missing = { loading: boolean; error: string | null };
type Dir = FileEntry[] | Missing;

/**
 * In the place of a folder's rows or a file's text until they are there. It stays through a new try: `useLoadAgain` counts
 * the tries while the error stays the same, and would ask for ever if it came back anew each time.
 */
function LoadNote({ state, load, className, style }: { state: Missing; load: () => void; className: string; style?: React.CSSProperties }) {
  const retry = useLoadAgain(state.error, load);
  if (state.loading || state.error === null) return <div className={`${className} muted`} style={style}>Loading…</div>;
  return (
    <div className={`${className} err-text load-note load-error`} style={style} role="alert">
      {state.error} <button type="button" className="link-btn" onClick={retry}>Retry</button>
    </div>
  );
}

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|json|py|rb|go|rs|java|kt|swift|c|h|cpp|cs|php|sh|zsh|bash|yml|yaml|toml|css|scss|html|xml|sql|vue|svelte)$/i;
const TEXT = /\.(md|markdown|txt|rst|csv|log)$|^(readme|license|changelog)/i;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|ico|bmp)$/i;

function FileTypeIcon({ name }: { name: string }) {
  if (IMAGE.test(name)) return <FileImageIcon />;
  if (CODE.test(name)) return <FileCodeIcon />;
  if (TEXT.test(name)) return <FileTextIcon />;
  return <FileIcon />;
}

/** Language from the file extension; falls back to plain text (no auto-detect: slow and often wrong). */
function highlight(path: string, text: string): string | null {
  const name = path.split("/").pop()!.toLowerCase();
  const ext = name.includes(".") ? name.split(".").pop()! : name;
  const lang = hljs.getLanguage(ext) ? ext : name === "dockerfile" ? "dockerfile" : name === "makefile" ? "makefile" : null;
  if (!lang || !hljs.getLanguage(lang)) return null;
  try {
    return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
}

const GUTTER_CHUNK = 2000;

/** Line numbers are built in chunks as you scroll, so a huge file doesn't build one giant string up front. */
function CodeView({ file, scroller }: { file: FileContent; scroller: React.RefObject<HTMLDivElement | null> }) {
  const html = useMemo(() => (file.content === null ? null : highlight(file.path, file.content)), [file]);
  const text = file.content ?? "";
  const lines = useMemo(() => Math.max(1, text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length), [text]);
  const [shown, setShown] = useState(Math.min(lines, GUTTER_CHUNK));
  // A refreshed file keeps its place, so also the numbers built so far.
  useEffect(() => setShown((n) => Math.min(lines, Math.max(n, GUTTER_CHUNK))), [lines]);
  useEffect(() => {
    const el = scroller.current;
    if (!el || shown >= lines) return;
    const onScroll = () => {
      if (el.scrollTop + el.clientHeight * 2 > el.scrollHeight * (shown / lines)) setShown((n) => Math.min(lines, n + GUTTER_CHUNK));
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [scroller, shown, lines]);
  const gutter = useMemo(() => Array.from({ length: shown }, (_, i) => i + 1).join("\n"), [shown]);
  if (file.tooLarge) return <div className="empty small">File is too large to show ({formatSize(file.size)}).</div>;
  if (file.binary) return <div className="empty small">Binary file ({formatSize(file.size)}), not shown.</div>;
  return (
    <div className="code-view">
      <pre className="code-gutter" aria-hidden>{gutter}</pre>
      {html !== null
        ? <pre className="code-text hljs" dangerouslySetInnerHTML={{ __html: html }} />
        : <pre className="code-text">{text}</pre>}
    </div>
  );
}

type FilesProps = { slug: string; ticket?: string | null; refreshSignal: number; narrow?: boolean; phonePanel?: boolean };

/**
 * Read-only tree of the board folder, or with `ticket` of that ticket's copy of it (gitignored entries hidden), with a
 * file viewer. `narrow`: the tree above the file instead of beside it (the side panel column).
 */
export function FilesView(props: FilesProps) {
  // Even returning to the same board or ticket starts a fresh visit.
  return <FilesVisit key={JSON.stringify([props.slug, props.ticket])} {...props} />;
}

function FilesVisit({ slug, ticket = null, refreshSignal, narrow = false, phonePanel = false }: FilesProps) {
  const [dirs, setDirs] = useState<Map<string, Dir>>(new Map());
  // Entries a capped folder didn't send (the server sends at most 2,000 per folder).
  const [more, setMore] = useState<Map<string, number>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [file, setFile] = useState<FileContent | Missing | null>(null);
  const [filter, setFilter] = useState("");
  const [copied, setCopied] = useState(false);
  // Narrow: one pane at a time, the tree, then the picked file with a way back.
  const [reading, setReading] = useState(false);
  const body = useRef<HTMLDivElement>(null);

  const tree = useRef<HTMLElement>(null);
  const phonePreview = phonePanel && narrow && reading && !!selected;
  const backToFiles = () => setReading(false);
  // The tree stays mounted. Focus once React has revealed it, without moving the phone list.
  useLayoutEffect(() => {
    if (!narrow || reading || !selected) return;
    const row = tree.current?.querySelector<HTMLElement>(`.tree-row[data-path="${CSS.escape(selected)}"]`);
    if (phonePanel) row?.focus({ preventScroll: true });
    else requestAnimationFrame(() => row?.focus());
  }, [narrow, reading, selected, phonePanel]);
  useBackEntry(phonePreview, backToFiles);
  useLayer(backToFiles, { active: phonePreview });

  // Root and expanded folders refresh independently, sometimes more than once.
  const pending = useRef(new Map<string, symbol>());
  const load = useCallback((path: string) => {
    const request = Symbol();
    pending.current.set(path, request);
    setDirs((m) => {
      const old = m.get(path);
      return new Map(m).set(path, { loading: true, error: old && "error" in old ? old.error : null });
    });
    api.files(slug, path, ticket).then(
      (r) => {
        if (pending.current.get(path) !== request) return;
        pending.current.delete(path);
        setDirs((m) => new Map(m).set(path, r.entries));
        setMore((m) => new Map(m).set(path, r.more ?? 0));
      },
      (e) => {
        if (pending.current.get(path) !== request) return;
        pending.current.delete(path);
        setDirs((m) => new Map(m).set(path, { loading: false, error: e.message }));
      },
    );
  }, [slug, ticket]);

  // Refresh can read the same path twice, so compare requests by order.
  const latestRead = useRef(0);
  const shown = useRef<string | null>(null);
  const openFile = useCallback((path: string, again = false) => {
    const request = ++latestRead.current;
    setSelected(path);
    const same = path === shown.current;
    shown.current = path;
    // Read again: the text stays until the new one is here, or the box would jump to the top.
    setFile((now) => (now && "error" in now ? { loading: true, error: same ? now.error : null } : again && now ? now : { loading: true, error: null }));
    setCopied(false);
    api.file(slug, path, ticket).then(
      (result) => { if (request === latestRead.current) setFile(result); },
      (e) => { if (request === latestRead.current) setFile({ loading: false, error: e.message }); },
    );
  }, [slug, ticket]);

  // Initial load, and Refresh: reload the root and every open folder, and the open file. A closed folder's list is
  // forgotten, so it is asked for anew when it opens.
  useEffect(() => {
    const kept = (path: string) => path === "" || expanded.has(path);
    for (const path of pending.current.keys()) if (!kept(path)) pending.current.delete(path);
    setDirs((m) => new Map([...m].filter(([path]) => kept(path))));
    load("");
    for (const p of expanded) load(p);
    if (selected) openFile(selected, true);
  }, [refreshSignal]);

  const toggle = (path: string) => {
    const next = new Set(expanded);
    if (next.has(path)) next.delete(path);
    else {
      next.add(path);
      if (!dirs.has(path)) load(path);
    }
    setExpanded(next);
  };

  // Filter over every folder loaded so far (the tree loads lazily, one level at a time).
  const needle = filter.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!needle) return [];
    const out: FileEntry[] = [];
    for (const d of dirs.values()) if (Array.isArray(d)) for (const e of d) if (e.path.toLowerCase().includes(needle)) out.push(e);
    return out.sort((a, b) => a.path.localeCompare(b.path)).slice(0, 300);
  }, [dirs, needle]);

  const onTreeKey = (e: React.KeyboardEvent) => {
    const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(".tree-row")];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const row = rows[at];
    const path = row.dataset.path!;
    const isDir = row.dataset.type === "dir";
    if (e.key === "ArrowDown") { e.preventDefault(); rows[Math.min(rows.length - 1, at + 1)]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); rows[Math.max(0, at - 1)]?.focus(); }
    else if (e.key === "ArrowRight" && isDir && !expanded.has(path)) { e.preventDefault(); toggle(path); }
    else if (e.key === "ArrowLeft" && isDir && expanded.has(path)) { e.preventDefault(); toggle(path); }
    else if (e.key === "ArrowLeft") {
      // Up to the parent folder.
      const parent = path.split("/").slice(0, -1).join("/");
      if (parent) { e.preventDefault(); rows.find((r) => r.dataset.path === parent)?.focus(); }
    }
  };

  const renderRow = (e: FileEntry, depth: number, flat = false) => (
    <button
      key={flat ? `m:${e.path}` : undefined}
      className={`tree-row${selected === e.path ? " selected" : ""}`}
      style={{ paddingLeft: `calc(var(--sp-3) + ${depth} * var(--sp-4))` }}
      title={e.path}
      role="treeitem"
      aria-expanded={e.type === "dir" && !flat ? expanded.has(e.path) : undefined}
      aria-selected={selected === e.path}
      data-path={e.path}
      data-type={e.type}
      onClick={() => {
        if (e.type === "dir") {
          if (flat) setFilter("");
          if (!flat || !expanded.has(e.path)) toggle(e.path);
        } else {
          openFile(e.path);
          setReading(true);
        }
      }}
    >
      <span className="tree-caret" aria-hidden>
        {e.type === "dir" && !flat ? (expanded.has(e.path) ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />) : null}
      </span>
      <span className="tree-icon" aria-hidden>
        {e.type === "dir" ? (expanded.has(e.path) ? <FolderOpenIcon /> : <FolderIcon />) : <FileTypeIcon name={e.name} />}
      </span>
      <span className={e.type === "dir" ? "tree-dir" : undefined}>{flat ? e.path : e.name}</span>
    </button>
  );

  const renderDir = (path: string, depth: number): React.ReactNode => {
    const d = dirs.get(path);
    const pad = { paddingLeft: `calc(var(--sp-3) + ${depth} * var(--sp-4))` };
    if (!d || "error" in d) return <LoadNote state={d ?? { loading: true, error: null }} load={() => load(path)} className="tree-note small" style={pad} />;
    if (!d.length && depth > 0) return <div className="tree-note muted small" style={pad}>Empty</div>;
    const left = more.get(path) ?? 0;
    return (
      <>
        {d.map((e) => (
          <div key={e.path} role="none">
            {renderRow(e, depth)}
            {e.type === "dir" && expanded.has(e.path) && <div role="group">{renderDir(e.path, depth + 1)}</div>}
          </div>
        ))}
        {left > 0 && (
          <div className="tree-note muted small" style={pad}>
            and {left.toLocaleString()} more {left === 1 ? "file" : "files"} (not shown)
          </div>
        )}
      </>
    );
  };

  // Nothing in the folder and no file open: one line, without a filter or a place to read.
  const root = dirs.get("");
  if (Array.isArray(root) && !root.length && !selected) {
    return <div className={`files-view${narrow ? " narrow" : ""}`}><div className="empty small">No files to show here.</div></div>;
  }

  const current = file && !("error" in file) ? file : null;

  return (
    <div className={`files-view${narrow ? " narrow" : ""}`}>
      <div className="file-side" hidden={narrow && reading && !!selected}>
        <div className="file-filter">
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter files…" aria-label="Filter files"
            onKeyDown={(e) => { if (e.key === "Escape" && filter) { e.preventDefault(); e.stopPropagation(); setFilter(""); } }} />
          {filter && (
            <button className="search-clear" aria-label="Clear filter" onClick={() => setFilter("")}><CloseIcon size={12} /></button>
          )}
        </div>
        <nav ref={tree} className="file-tree" aria-label="Files" role="tree" onKeyDown={onTreeKey}>
          {needle ? (
            <>
              {matches.map((e) => renderRow(e, 0, true))}
              <div className="tree-note muted small">
                {matches.length ? "" : "No match. "}Searches folders you've opened so far.
              </div>
            </>
          ) : renderDir("", 0)}
        </nav>
      </div>
      <div className="file-viewer" hidden={narrow && !(reading && selected)}>
        {selected && (
          <div className="file-viewer-head">
            {narrow && (
              <button className="icon-btn tiny" aria-label="Back to the files" title="Back to the files"
                onClick={backToFiles}>
                <ChevronLeftIcon size={12} />
              </button>
            )}
            <span className="file-viewer-path" title={selected}>{selected}</span>
            {current && <span className="muted">{formatSize(current.size)}</span>}
            <button className="icon-btn tiny" aria-label="Copy path" title="Copy path (relative to the folder)"
              onClick={async () => { await copy(selected); setCopied(true); setTimeout(() => setCopied(false), 1400); }}>
              {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
            </button>
            <button className="icon-btn tiny" aria-label="Open in default app" title="Open in its default app"
              onClick={() => api.openFile(slug, selected, ticket).catch((e) => tapFailed(e, "open", selected))}>
              <ExternalIcon size={12} />
            </button>
          </div>
        )}
        {/* A box per file: the next one starts at its first line. */}
        <div key={selected} className="file-viewer-body" ref={body}>
          {!selected ? <div className="empty small">Pick a file to view it.</div>
            : !file || "error" in file ? <LoadNote state={file ?? { loading: true, error: null }} load={() => openFile(selected)} className="empty small" />
            : <CodeView file={file} scroller={body} />}
        </div>
      </div>
    </div>
  );
}
