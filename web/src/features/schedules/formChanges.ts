/** A list by what is in it, whatever its order. */
const same = (a: unknown, b: unknown): boolean => Array.isArray(a) && Array.isArray(b)
  ? a.length === b.length && a.map((x) => JSON.stringify(x)).sort().join() === b.map((x) => JSON.stringify(x)).sort().join()
  : JSON.stringify(a) === JSON.stringify(b);

/**
 * The fields the user changed since the form opened. Save sends only these: an AI may have changed the others
 * meanwhile, and sending what the form still shows would put the old ones back. Never compare with the newest values.
 */
export const formChanges = <T extends object>(now: T, opened: T): Partial<T> =>
  Object.fromEntries(Object.entries(now).filter(([k, v]) => !same(v, opened[k as keyof T]))) as Partial<T>;
