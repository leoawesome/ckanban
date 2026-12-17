/** Short forms written in capitals when they are a whole word of a handle (the server's list: `base/src/team/names.rs`). */
const CAPITALS = new Set(["ai", "api", "pr", "qa", "seo", "ui", "ux"]);

/** A handle in words, for a teammate or squad with no typed name: "blast-radius" -> "Blast radius", "qa-lead" -> "QA lead". */
export function handleName(handle: string): string {
  const s = handle.replace(/[-_]+/g, " ").trim();
  if (!s) return handle;
  return s.split(" ").map((w, i) => (CAPITALS.has(w) ? w.toUpperCase() : i ? w : w[0].toUpperCase() + w.slice(1))).join(" ");
}
