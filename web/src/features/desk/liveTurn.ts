// Whose turn it is to draw in 3D: one close-up desk at a time on a page, the newest one. The others show the flat face
// and take over when it goes (a teammate's page under an open sheet, for example).
type Turn = symbol;
const waiting: Turn[] = [];
const listeners = new Set<() => void>();
const tell = () => { for (const f of listeners) f(); };

/** Asks for the 3D turn; call the answer to give it up. */
export function takeTurn(t: Turn): () => void {
  waiting.push(t);
  tell();
  return () => {
    const i = waiting.indexOf(t);
    if (i < 0) return;
    waiting.splice(i, 1);
    tell();
  };
}
export const hasTurn = (t: Turn): boolean => waiting[waiting.length - 1] === t;
export function onTurn(f: () => void): () => void {
  listeners.add(f);
  return () => void listeners.delete(f);
}
