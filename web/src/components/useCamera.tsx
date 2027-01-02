import { PHONE_QUERY, useMedia } from "../hooks/usePhone";
import { PHOTO_ACCEPT } from "../lib/attachText";

/** Rotation can replace the whole editor. Keep the native picker with the page
 * until it returns, with the callback of the draft that opened it. */
export function useCamera(onPhoto: (files: File[]) => void) {
  const show = useMedia(`${PHONE_QUERY} and (pointer: coarse)`);
  if (!show) return null;
  return () => {
    // Older browsers can dismiss a picker without firing cancel.
    document.querySelector("input[data-camera-picker]")?.remove();
    const input = document.createElement("input");
    input.type = "file";
    input.hidden = true;
    input.dataset.cameraPicker = "";
    input.accept = PHOTO_ACCEPT;
    input.setAttribute("capture", "environment");
    input.addEventListener("cancel", () => input.remove());
    input.addEventListener("change", () => {
      const photo = input.files?.[0];
      input.remove();
      if (photo) onPhoto([photo]);
    });
    document.body.append(input);
    input.click();
  };
}
