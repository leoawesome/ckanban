// A person on a shared ticket: a letter in their colour, with a green dot while their page is open. Never a teammate's face.
import type { CSSProperties } from "react";

const letter = (name: string) => [...name.trim()][0]?.toUpperCase() ?? "?";
/** The colour of a person (0 to 5), or of the ticket's owner. */
export const personColor = (color: number | "owner") => `var(--person-${color === "owner" ? "owner" : Math.abs(Math.trunc(color) || 0) % 6})`;

export function PersonFace({ name, color, size, here }: { name: string; color: number | "owner"; size: 20 | 24 | 28 | 32 | 36; here?: boolean }) {
  return (
    <span className="person-face" data-size={size} style={{ background: personColor(color) } as CSSProperties} aria-hidden>
      {letter(name)}{here && <i />}
    </span>
  );
}

/** Up to three faces that overlap a little. */
export function PersonStack({ people, size }: { people: readonly { id: string; name: string; color: number }[]; size: 20 | 24 }) {
  return <span className="person-stack">{people.slice(0, 3).map((p) => <PersonFace key={p.id} name={p.name} color={p.color} size={size} />)}</span>;
}
