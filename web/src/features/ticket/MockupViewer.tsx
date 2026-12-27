import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useFrameOver } from "../../app/ticketFrame";
import { ExternalIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { usePhone } from "../../hooks/usePhone";
import { stepPhoto } from "../../lib/photoSteps";
import { FRAME_CLOSE, openInTab, forPopup } from "../files/Outputs";
import { CommentCards, CommentSwitch, PICK_HINT, useFrameComments } from "../files/MockComments";
import type { FormMark } from "../files/mockParts";
import { DesignPickBar } from "./DesignPickBar";
import { plainMarkdown } from "./miniMarkdown";

/**
 * A questions form's mockups, large, over the page (the full page on a phone): previous and next (buttons, ← →) through
 * the question's options that have one, and the pick button. The form under it stays as it was; Modal closes it on Esc,
 * ×, a click outside and the phone's Back, and gives focus back to the Preview button.
 */
export function MockupViewer({ options, start, loadMockup, button, disabled, remark, marks, onMark, onUnmark, onUse, onClose }: {
  options: { label: string; mockup: string }[];
  start: number;
  loadMockup: (mockup: string) => Promise<string>;
  /** The pick button for an option, by the form's own rules (formPreview.ts `pickButton`). */
  button: (label: string) => { label: string; picked: boolean };
  disabled: boolean;
  /** The form's own box for typed words on this question, between the mockup and the pick button. It is told which option is shown. */
  remark?: (shown: string) => React.ReactNode;
  /** Comments on this question's mockups. They are lines in `remark`'s box, so they go with the answers. */
  marks: FormMark[];
  /** `shown`: the option on screen, as for `remark`. */
  onMark: (mark: Omit<FormMark, "n">, shown: string) => void;
  onUnmark: (id: string, shown: string) => void;
  /** Pick the shown option in the form (and close). */
  onUse: (label: string) => void;
  onClose: () => void;
}) {
  const phone = usePhone();
  useFrameOver("window");
  const [at, setAt] = useState(start);
  const count = options.length;
  const { label, mockup } = options[Math.min(at, count - 1)];
  const go = (by: number) => setAt((i) => stepPhoto(i, by, count));

  // Loaded once per file while this is open; one that failed is tried again when the user comes back to it.
  const [loaded, setLoaded] = useState<Record<string, { html?: string; error?: string }>>({});
  const page = loaded[mockup];
  const html = page?.html;
  useEffect(() => {
    if (html !== undefined) return;
    let gone = false;
    const set = (v: { html?: string; error?: string }) => { if (!gone) setLoaded((m) => ({ ...m, [mockup]: v })); };
    set({});
    loadMockup(mockup).then((h) => set({ html: h }), (e: Error) => set({ error: e.message }));
    return () => { gone = true; };
    // Only when another mockup is shown: `html` changing is this load landing.
  }, [mockup, loadMockup]);

  // Esc pressed inside the mockup. The page in the frame is untrusted: only this frame, and only this one word, counts.
  const shown = useMemo(() => (html === undefined ? undefined : forPopup(html)), [html]);
  const c = useFrameComments({
    html: shown, file: mockup, list: marks.filter((m) => m.file === mockup), locked: disabled,
    save: (mark) => onMark({ ...mark, file: mockup }, label), remove: (id) => onUnmark(id, label),
  });
  const { frame } = c;
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (frame.current && e.source === frame.current.contentWindow && e.data === FRAME_CLOSE) close.current();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const name = plainMarkdown(label);
  const use = button(label);
  // Events here must not reach the form (its keys pick options) or the ticket panel (its swipe right leaves the ticket).
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return createPortal(
    <div onClick={stop} onKeyDown={stop} onPointerDown={stop} onTouchStart={stop}>
      <Modal title={name} onClose={onClose} className="auto-modal mock-modal" focusDialog
        beforeClose={<>
          <CommentSwitch c={c} />
          {!phone && <button type="button" className="icon-btn" disabled={html === undefined} onClick={() => html !== undefined && openInTab(mockup, html)}
            aria-label="Open in new tab" title="Open in new tab"><ExternalIcon /></button>}
        </>}
        onKeys={(e) => {
          if ((e.target as HTMLElement).tagName === "TEXTAREA") return; // the arrows move in the words
          if (count < 2 || e.metaKey || e.ctrlKey || e.altKey) return;
          if (e.key === "ArrowLeft") { e.preventDefault(); go(-1); }
          else if (e.key === "ArrowRight") { e.preventDefault(); go(1); }
        }}>
        <div className="mock-stage">
          {/* A new frame per option: one frame changing its page would add a step to the browser's history, and Back would undo that instead of closing. */}
          {html !== undefined
            ? <iframe key={at} ref={frame} className="mock-frame" sandbox="allow-scripts" srcDoc={c.doc} title={`Mockup: ${name}`} />
            : <div className="mock-note muted" role="status">{page?.error ? `This mockup couldn't be loaded: ${page.error}` : "Loading the mockup…"}</div>}
        </div>
        {remark && (
          <div className="mock-say">
            {/* The box lists the comments; only one whose part is gone has no number on the page to tap. */}
            {c.missing.size > 0 && <CommentCards c={c} list={c.list.filter((m) => c.missing.has(m.id))} />}
            {c.on && !c.list.length && <p className="mc-hint muted small">{PICK_HINT}</p>}
            {remark(label)}
          </div>
        )}
        {c.editor}
        <DesignPickBar at={at} count={count} onFlip={count > 1 ? go : undefined} picked={use.picked} label={use.label} disabled={disabled} onUse={() => onUse(label)} />
      </Modal>
    </div>,
    document.body,
  );
}
