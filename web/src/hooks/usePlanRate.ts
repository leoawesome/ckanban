import { useEffect, useState } from "react";
import { api } from "../lib/api";

/** Reuse the rate this long: it is a median over past windows and moves slowly. */
const REUSE_MS = 10 * 60_000;
/** No rate yet (the server is still reading its history at start, or has none): ask again sooner. */
const RETRY_MS = 30_000;

let cached: { rate: number | null; at: number } | null = null;
let inFlight: Promise<number | null> | null = null;

function fetchRate(): Promise<number | null> {
  if (cached && Date.now() - cached.at < (cached.rate === null ? RETRY_MS : REUSE_MS)) return Promise.resolve(cached.rate);
  inFlight ??= api.planTotals()
    .then((t) => t.plans?.claude?.fiveHour?.pctPerUsd ?? null)
    .catch(() => cached?.rate ?? null)
    .then((rate) => {
      cached = { rate, at: Date.now() };
      inFlight = null;
      return rate;
    });
  return inFlight;
}

/**
 * % of the 5-hour window per dollar at the recent rate (GET /api/plan), to show dollar limits and older dollar amounts
 * as plan %. Null until known or without window history: show a limit's dollars then. One request shared by every
 * screen, reused for 10 minutes.
 */
export function usePlanRate(): number | null {
  const [rate, setRate] = useState<number | null>(cached?.rate ?? null);
  useEffect(() => {
    let live = true;
    void fetchRate().then((r) => { if (live) setRate(r); });
    return () => { live = false; };
  }, []);
  return rate;
}
