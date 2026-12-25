/** What to do in the two windows the button opened. `then`: what happens here once it is on. */
export function DiskAccessSteps({ then }: { then: string }) {
  return (
    <ol className="access-steps">
      <li>Mac settings is open at Full Disk Access.</li>
      <li>Drag <b>ckanban-rs</b> from the Finder window into the list. If it is in the list already, go to step 3.</li>
      <li>Switch it on. {then} On macOS 26 the list may not show it; it can still be on.</li>
    </ol>
  );
}
