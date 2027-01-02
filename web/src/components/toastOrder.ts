type Note = { id: number; ms: number; tone: string; action?: { label: string }; leaving?: boolean };

export function folds(t: Note) {
  return t.ms > 0 && t.tone !== "error" && t.action?.label === "Undo";
}

/** The store appends in id order. A sheet shows only the group containing the newest id. */
export function toastOrder<T extends Note>(list: T[], phone: boolean) {
  const undos: T[] = [], others: T[] = [];
  let newest = 0;
  for (const t of list) {
    if (!t.leaving) newest = t.id;
    if (phone && folds(t)) {
      if (!t.leaving) undos.push(t);
    } else others.push(t);
  }
  return { undos: undos.reverse(), others, newest };
}
