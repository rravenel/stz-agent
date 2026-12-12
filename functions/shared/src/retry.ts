// Back-off for dependency failures (#0034): Prime exits and Com wakes it
// later, so nobody pays for 2 GB of Lambda to sit and wait.

/** Delay before retry n (1-based). Past the end, Prime gives up and the client takes over. */
export const RETRY_DELAYS_S = [15, 30, 60] as const;

/** The delay before retry `attempt`, or null when the chain is exhausted. */
export function retryDelay(attempt: number): number | null {
  return RETRY_DELAYS_S[attempt - 1] ?? null;
}
