/**
 * Async mutex keyed by arbitrary strings.
 *
 * Two use cases:
 *   1. Per-project lock (`withProjectLock`) — serializes full ingest
 *      runs so index.md/overview.md/log.md writes don't interleave.
 *   2. Per-file lock (`withFileLock`) — fine-grained serialization
 *      for shared wiki files when we allow concurrent ingests.
 *
 * The lock is a simple promise chain. No timeouts, no fairness, no
 * re-entrancy detection. If `fn` hangs, the lock is held until it
 * resolves; we'd rather have back-pressure than corruption.
 */

const locks = new Map<string, Promise<unknown>>()

async function runUnderLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  locks.set(key, prev.then(() => next))
  try {
    await prev.catch(() => {})
    return await fn()
  } finally {
    release()
    if (locks.size > 1024) {
      locks.delete(key)
    } else {
      const tail = locks.get(key)
      if (tail) {
        Promise.resolve().then(() => {
          if (locks.get(key) === tail) {
            locks.delete(key)
          }
        })
      }
    }
  }
}

/**
 * Run `fn` while holding the per-`projectPath` lock. Use for full-project
 * serialization (legacy path or when concurrent ingests are disabled).
 */
export async function withProjectLock<T>(
  projectPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  return runUnderLock(projectPath, fn)
}

/**
 * Run `fn` while holding a lock for a specific file path. Use for
 * fine-grained serialization of shared wiki files (index.md,
 * overview.md, log.md) while allowing concurrent ingests to process
 * entity/concept/source pages independently.
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  return runUnderLock(filePath, fn)
}

/** Test-only — drop all live locks. */
export function __resetProjectLocksForTesting(): void {
  locks.clear()
}
