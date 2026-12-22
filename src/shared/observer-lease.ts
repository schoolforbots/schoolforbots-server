import { setTimeout as sleep } from 'node:timers/promises'

/**
 * How long an observer answer may be sent and shown: counted from before the database snapshot that allowed it, so an
 * answer that has not seen a withdrawal is out of time at most this long after the withdrawal was committed.
 */
export const LEASE_MS = 2000

/** The lease, and time to spare for the write to the network. */
const SETTLE_MS = LEASE_MS + 250

/**
 * Waits until no answer allowed before this call can still be sent or be on a page. For a withdrawal: call it once the
 * write is committed, outside its transaction, and only then say it is done.
 */
export async function settleWithdrawal(): Promise<void> {
  const until = performance.now() + SETTLE_MS
  // A timer may fire a little early.
  for (let left = SETTLE_MS; left > 0; left = until - performance.now()) await sleep(Math.ceil(left))
}
