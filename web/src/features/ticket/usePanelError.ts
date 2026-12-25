import { useEffect, useState } from "react";
import { toast } from "../../components/toast";
import { boardDown, NO_ANSWER } from "../../lib/boardDown";

/**
 * The red box on top of an open ticket. "The board isn't answering." goes once the board is back and the user looks at
 * the page: a short message takes its place, as the press itself is lost or its answer is. Other errors stay.
 */
export function usePanelError() {
  const [error, setError] = useState<string | null>(null);
  const lost = error === NO_ANSWER;
  useEffect(() => {
    if (!lost) return;
    const back = () => {
      if (document.hidden || boardDown.state() !== "up") return;
      setError(null);
      toast("The board is back. Check if your last press worked.", { ms: 9000, always: true });
    };
    // It may have answered between the lost press and this moment.
    back();
    const off = boardDown.subscribe(back);
    document.addEventListener("visibilitychange", back);
    return () => {
      off();
      document.removeEventListener("visibilitychange", back);
    };
  }, [lost]);
  return [error, setError] as const;
}
