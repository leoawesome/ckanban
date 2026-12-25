import { useMedia } from "../../hooks/usePhone";

/**
 * Beside the QR code of either way in: what to do on the phone. Not shown on a phone or tablet, which is already there
 * (by touch, not width: a narrow window on the computer still needs the steps).
 */
export function PhoneSteps({ tailscale }: { tailscale?: boolean }) {
  if (useMedia("(pointer: coarse)")) return null;
  return (
    <ol className="pa-howto">
      {tailscale && <li>Sign in to the Tailscale app on your phone.</li>}
      <li>Scan this with your phone's camera.</li>
      <li>Add it to the Home Screen.</li>
      <li>Turn on alerts there.</li>
    </ol>
  );
}
