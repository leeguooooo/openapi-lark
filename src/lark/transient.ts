import { spawnSync } from 'node:child_process';

/**
 * Lark errors that go away on their own, so a call that hits one is worth
 * repeating instead of failing the doc.
 *
 * - 131009: wiki lock contention when many children are created under one
 *   parent in quick succession.
 * - 20008 "The user does not exist.": returned intermittently to the BOT
 *   identity. Measured 2026-09-11: the same `wiki +node-list` fails 2 of 20
 *   times as bot and 0 of 20 as user, on nodes that list fine a moment later.
 *   A sync that happens to touch a node during one of those misses fails it.
 * - HTTP 429 / 99991400: rate limiting, including on the tenant-access-token
 *   fetch lark-cli does before the real call
 *   ("failed to parse TAT response (HTTP 429)").
 */
export function looksTransient(body: string): boolean {
  return (
    body.includes('131009') ||
    body.toLowerCase().includes('lock contention') ||
    /"code":\s*(20008|99991400)\b/.test(body) ||
    /HTTP 429\b/.test(body)
  );
}

/** Synchronous sleep for retry backoff, so sync callers need not become async. */
export function sleepSync(ms: number): void {
  const until = Date.now() + ms;
  spawnSync('sleep', [(ms / 1000).toFixed(3)], { stdio: 'ignore', timeout: ms + 5000 });
  // Guard in case sleep is unavailable (Windows): busy-wait the short tail.
  while (Date.now() < until) {
    /* busy wait */
  }
}

export const MAX_RETRIES = 4;

/**
 * Run `attempt` until it succeeds, fails for a non-transient reason, or runs
 * out of retries. Backoff is 250 / 500 / 1000 / 2000 ms (~3.75s worst case).
 *
 * `failureBody` returns the text to classify when the attempt failed, or null
 * when it succeeded. Returns the last attempt's result either way; the caller
 * decides how to report a failure.
 */
export function retryTransient<T>(attempt: () => T, failureBody: (r: T) => string | null): T {
  let r = attempt();
  for (let i = 0; i < MAX_RETRIES; i++) {
    const body = failureBody(r);
    if (body === null || !looksTransient(body)) return r;
    sleepSync(250 * Math.pow(2, i));
    r = attempt();
  }
  return r;
}
