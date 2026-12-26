/** The keyboard and a screen reader stay out of what `el` covers. Messages (toasts) lie over it and stay in reach. */
export function quietOutside(el: HTMLElement): () => void {
  const quiet: Element[] = [];
  for (let at: Element = el; at.parentElement && at !== document.body; at = at.parentElement) {
    for (const x of at.parentElement.children) {
      if (x === at || x.hasAttribute("inert") || x.matches(".toaster, script, style") || x.querySelector(".toaster")) continue;
      x.setAttribute("inert", "");
      quiet.push(x);
    }
  }
  return () => quiet.forEach((x) => x.removeAttribute("inert"));
}
