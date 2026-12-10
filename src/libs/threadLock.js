const AsyncLock = require('async-lock')

// Process-wide: per-request ThreadService instances can't coordinate on their own.
// In-process only — swap for a distributed lock (e.g. Redis SET NX PX) if the bot
// ever runs as multiple replicas.
const threadLock = new AsyncLock()

/**
 * Resolve (or create) the thread for `incoming`, then run `exchange(thread)`
 * while holding that thread's lock, so overlapping replies into one thread
 * never interleave their append → chat → updateReply steps.
 *
 * - Existing thread: the lock is taken *before* resolveOrCreate(), so history
 *   is loaded only after any in-flight exchange has fully persisted.
 * - New thread: the lock is taken on the freshly created id before
 *   exchange() runs. No other request can find the thread before then,
 *   because messages are only mapped to it by appendPrompt() inside
 *   exchange(). A reply to this first message arriving mid-exchange
 *   therefore waits for it.
 *
 * Resolves to undefined without calling exchange() when the message doesn't
 * belong to (or start) a thread.
 */
async function withThreadLock (threadService, incoming, exchange, lock = threadLock) {
  const existingId = await threadService.lockKeyFor(incoming)
  if (existingId) {
    return lock.acquire(existingId, async () => {
      const thread = await threadService.resolveOrCreate(incoming)
      if (thread) return exchange(thread)
    })
  }

  const thread = await threadService.resolveOrCreate(incoming)
  if (!thread) return
  return lock.acquire(thread.id, () => exchange(thread))
}

module.exports = { withThreadLock, threadLock }
