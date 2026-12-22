import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { ClaudeDefaults } from "../lib/models";

// What Claude Code uses by itself on each board, read once per page: it only changes when the user edits its settings.
const claudeReads = new Map<string, Promise<ClaudeDefaults | null>>();
export function useClaudeDefaults(slug: string): ClaudeDefaults | null {
  const [claude, setClaude] = useState<ClaudeDefaults | null>(null);
  useEffect(() => {
    let read = claudeReads.get(slug);
    if (!read) claudeReads.set(slug, read = api.claudeDefaults(slug).catch(() => { claudeReads.delete(slug); return null; }));
    let live = true;
    read.then(d => { if (live) setClaude(d); });
    return () => { live = false; };
  }, [slug]);
  return claude;
}
