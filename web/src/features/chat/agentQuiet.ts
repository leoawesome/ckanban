/** "last step 4m ago" while a running helper has gone a minute or more without a new step, so a long wait doesn't look
 *  like steady work (and a stuck helper shows); null before that. */
export function quietText(updatedAt: string, now: number): string | null {
  const s = Math.floor((now - new Date(updatedAt).getTime()) / 1000);
  if (!(s >= 60)) return null;
  return `last step ${s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`} ago`;
}
