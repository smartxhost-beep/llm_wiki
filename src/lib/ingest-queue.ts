import { readFile, writeFile, deleteFile } from "@/commands/fs"
import { autoIngest } from "./ingest"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath, isAbsolutePath } from "@/lib/path-utils"
import { getProjectPathById } from "@/lib/project-identity"
import { hasUsableLlm } from "@/lib/has-usable-llm"

// ── Types ─────────────────────────────────────────────────────────────────

export interface IngestTask {
  id: string
  /** Stable project UUID (see project-identity.ts). Prefer this to
   *  `projectPath` because the filesystem location can change — tasks
   *  look up the current path via the registry at run time. */
  projectId: string
  sourcePath: string  // relative to project: "raw/sources/folder/file.pdf"
  folderContext: string  // e.g. "AI-Research > papers" or ""
  status: "pending" | "processing" | "done" | "failed"
  addedAt: number
  error: string | null
  retryCount: number
}

// ── State ─────────────────────────────────────────────────────────────────

let queue: IngestTask[] = []
/** UUID of the currently-active project. Used as a stale-context guard. */
let currentProjectId = ""
/** Cached filesystem path of the currently-active project. Kept in lock-
 *  step with `currentProjectId` by pauseQueue / restoreQueue so sync
 *  callers (saveQueue, cancelTask, etc.) don't need a registry lookup. */
let currentProjectPath = ""
// Per-task abort controllers and written-files tracking for concurrent processing.
const taskAbortControllers = new Map<string, AbortController>()
const taskWrittenFiles = new Map<string, string[]>()
// Track whether any task has been processed since the last drain.
let processedSinceDrain = false
// Abort controller for the review-sweep LLM call.
let sweepAbortController: AbortController | null = null

// ── Persistence ───────────────────────────────────────────────────────────

function queueFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/ingest-queue.json`
}

async function saveQueue(projectPath: string): Promise<void> {
  try {
    // Only save pending and failed tasks (done tasks are removed)
    const toSave = queue.filter((t) => t.status !== "done")
    await writeFile(queueFilePath(projectPath), JSON.stringify(toSave, null, 2))
  } catch {
    // non-critical
  }
}

async function loadQueue(projectPath: string, projectId: string): Promise<IngestTask[]> {
  try {
    const raw = await readFile(queueFilePath(projectPath))
    const tasks = JSON.parse(raw) as IngestTask[]
    // Backfill projectId for tasks persisted before the field existed.
    // Files live inside a specific project, so every task in this file
    // belongs to `projectId` regardless of what's on disk.
    return tasks.map((t) => ({
      ...t,
      projectId: t.projectId ?? projectId,
    }))
  } catch {
    return []
  }
}

// ── Queue Operations ──────────────────────────────────────────────────────

function generateId(): string {
  return `ingest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function normalizeSourcePathForQueue(sourcePath: string): string {
  const normalized = normalizePath(sourcePath)
  if (currentProjectPath && normalized.startsWith(`${currentProjectPath}/`)) {
    return normalized.slice(currentProjectPath.length + 1)
  }
  return normalized
}

function sameQueuedSourcePath(a: string, b: string): boolean {
  return normalizeSourcePathForQueue(a) === normalizeSourcePathForQueue(b)
}

function upsertQueuedIngestTask(
  projectId: string,
  sourcePath: string,
  folderContext: string,
): string {
  const normalizedSourcePath = normalizeSourcePathForQueue(sourcePath)
  const pendingOrFailed = queue.find((t) =>
    t.projectId === projectId &&
    (t.status === "pending" || t.status === "failed") &&
    sameQueuedSourcePath(t.sourcePath, normalizedSourcePath)
  )

  if (pendingOrFailed) {
    pendingOrFailed.sourcePath = normalizedSourcePath
    pendingOrFailed.folderContext = folderContext || pendingOrFailed.folderContext
    pendingOrFailed.status = "pending"
    pendingOrFailed.error = null
    pendingOrFailed.retryCount = 0
    return pendingOrFailed.id
  }

  const processing = queue.find((t) =>
    t.projectId === projectId &&
    t.status === "processing" &&
    sameQueuedSourcePath(t.sourcePath, normalizedSourcePath)
  )
  const pendingRerun = processing
    ? queue.find((t) =>
        t.projectId === projectId &&
        t.status === "pending" &&
        sameQueuedSourcePath(t.sourcePath, normalizedSourcePath)
      )
    : null

  if (pendingRerun) {
    return pendingRerun.id
  }

  const task: IngestTask = {
    id: generateId(),
    projectId,
    sourcePath: normalizedSourcePath,
    folderContext,
    status: "pending",
    addedAt: Date.now(),
    error: null,
    retryCount: 0,
  }
  queue.push(task)
  return task.id
}

/**
 * Delete files written by a cancelled / failed ingest, AND drop the
 * matching pages' chunks from LanceDB. Called from the cancel paths
 * (cancelTask, cancelAllTasks).
 *
 * Per-file errors are swallowed (best-effort cleanup) — a missing
 * file or LanceDB unavailable shouldn't abort the cancel flow.
 * Structural pages (index/log/overview) aren't embedded, so the
 * cascade no-ops for them.
 */
export async function cleanupWrittenFiles(
  projectPath: string,
  filePaths: string[],
): Promise<void> {
  const { cascadeDeleteWikiPage } = await import("@/lib/wiki-page-delete")
  for (const filePath of filePaths) {
    const fullPath = isAbsolutePath(filePath)
      ? normalizePath(filePath)
      : `${projectPath}/${filePath}`
    try {
      await cascadeDeleteWikiPage(projectPath, fullPath)
    } catch {
      // file may not exist / lancedb unavailable — non-critical
    }
  }
}

/**
 * Add a file to the ingest queue. The project MUST be the currently-
 * active project — switching first is a prerequisite. Returns the new
 * task's id.
 */
export async function enqueueIngest(
  projectId: string,
  sourcePath: string,
  folderContext: string = "",
): Promise<string> {
  if (!currentProjectId || currentProjectId !== projectId) {
    throw new Error(
      `enqueueIngest: project ${projectId} is not the active project (current: ${currentProjectId || "<none>"})`,
    )
  }

  const id = upsertQueuedIngestTask(projectId, sourcePath, folderContext)
  await saveQueue(currentProjectPath)

  fillSlots(currentProjectId)

  return id
}

/**
 * Add multiple files to the queue at once. Same active-project
 * requirement as enqueueIngest.
 */
export async function enqueueBatch(
  projectId: string,
  files: Array<{ sourcePath: string; folderContext: string }>,
): Promise<string[]> {
  if (!currentProjectId || currentProjectId !== projectId) {
    throw new Error(
      `enqueueBatch: project ${projectId} is not the active project (current: ${currentProjectId || "<none>"})`,
    )
  }

  const ids: string[] = []
  for (const file of files) {
    ids.push(upsertQueuedIngestTask(projectId, file.sourcePath, file.folderContext))
  }

  await saveQueue(currentProjectPath)
  console.log(`[Ingest Queue] Enqueued ${files.length} files`)
  fillSlots(currentProjectId)

  return ids
}

/**
 * Retry a failed task. Only valid for tasks in the active project's
 * queue.
 */
export async function retryTask(taskId: string): Promise<void> {
  const task = queue.find((t) => t.id === taskId)
  if (!task) return
  if (task.projectId !== currentProjectId) return

  task.status = "pending"
  task.error = null
  await saveQueue(currentProjectPath)
  fillSlots(currentProjectId)
}

/**
 * Cancel a pending or processing task.
 * If processing, aborts the LLM call and cleans up generated files.
 */
export async function cancelTask(taskId: string): Promise<void> {
  const task = queue.find((t) => t.id === taskId)
  if (!task) return
  if (task.projectId !== currentProjectId) return

  if (task.status === "processing") {
    const ac = taskAbortControllers.get(taskId)
    if (ac) {
      ac.abort()
      taskAbortControllers.delete(taskId)
    }

    const files = taskWrittenFiles.get(taskId)
    if (files && files.length > 0) {
      await cleanupWrittenFiles(currentProjectPath, files)
      console.log(`[Ingest Queue] Cleaned up ${files.length} files from cancelled task`)
    }
    taskWrittenFiles.delete(taskId)
    activeCount = Math.max(0, activeCount - 1)
  }

  queue = queue.filter((t) => t.id !== taskId)
  await saveQueue(currentProjectPath)
  console.log(`[Ingest Queue] Cancelled: ${task.sourcePath}`)

  fillSlots(currentProjectId)
}

/**
 * Clear all done/failed tasks from the active project's queue.
 */
export async function clearCompletedTasks(): Promise<void> {
  queue = queue.filter((t) => t.status === "pending" || t.status === "processing")
  await saveQueue(currentProjectPath)
}

/**
 * Cancel everything that's not finished in the active project's queue:
 * aborts the running task (if any), cleans up its partial output, and
 * drops every pending + processing item.
 *
 * Failed tasks are retained so the user can still see / retry them.
 * Returns the number of tasks removed from the queue.
 */
export async function cancelAllTasks(): Promise<number> {
  // Abort all in-progress tasks
  for (const [taskId, ac] of taskAbortControllers) {
    ac.abort()
    const files = taskWrittenFiles.get(taskId)
    if (files && files.length > 0) {
      await cleanupWrittenFiles(currentProjectPath, files)
    }
  }
  taskAbortControllers.clear()
  taskWrittenFiles.clear()
  activeCount = 0

  const before = queue.length
  queue = queue.filter((t) => t.status === "failed")
  const removed = before - queue.length

  await saveQueue(currentProjectPath)
  console.log(`[Ingest Queue] Cancelled all: ${removed} tasks removed`)
  return removed
}

/**
 * Get current queue state.
 */
export function getQueue(): readonly IngestTask[] {
  return queue
}

/**
 * Get queue summary.
 */
export function getQueueSummary(): { pending: number; processing: number; failed: number; total: number } {
  return {
    pending: queue.filter((t) => t.status === "pending").length,
    processing: queue.filter((t) => t.status === "processing").length,
    failed: queue.filter((t) => t.status === "failed").length,
    total: queue.length,
  }
}

/**
 * Clear all in-memory queue state without touching disk. Used by tests
 * that want a clean slate between cases. **Production code should use
 * `pauseQueue()` on project switch**, which flushes pending state to
 * disk before clearing memory.
 */
export function clearQueueState(): void {
  for (const ac of taskAbortControllers.values()) {
    ac.abort()
  }
  if (sweepAbortController) {
    sweepAbortController.abort()
  }
  taskAbortControllers.clear()
  taskWrittenFiles.clear()
  queue = []
  activeCount = 0
  currentProjectId = ""
  currentProjectPath = ""
  sweepAbortController = null
  processedSinceDrain = false
}

/**
 * Project-switch handshake. Flushes the active project's current queue
 * state to its disk file (so pending/failed tasks survive the switch),
 * reverts any processing task to pending, then clears in-memory state
 * so the next `restoreQueue()` can safely load a different project.
 *
 * Must be called before opening or switching to a different project.
 * Must be `await`ed — the disk flush is async.
 */
export async function pauseQueue(): Promise<void> {
  if (!currentProjectId || !currentProjectPath) {
    // Nothing to pause (no active project)
    return
  }

  const pausedProjectPath = currentProjectPath

  for (const ac of taskAbortControllers.values()) {
    ac.abort()
  }
  if (sweepAbortController) {
    sweepAbortController.abort()
    sweepAbortController = null
  }
  taskAbortControllers.clear()
  taskWrittenFiles.clear()
  activeCount = 0

  // Revert any in-flight processing task back to pending.
  for (const task of queue) {
    if (task.status === "processing") {
      task.status = "pending"
    }
  }

  await saveQueue(pausedProjectPath)

  queue = []
  currentProjectId = ""
  currentProjectPath = ""
  processedSinceDrain = false
}

// ── Restore on startup ───────────────────────────────────────────────────

/**
 * Load queue from disk and resume processing. Called on app startup
 * and when opening / switching to a project. `pauseQueue()` must have
 * been called first (or the active project already cleared) so that
 * in-memory state is not contaminated from the previous project.
 */
export async function restoreQueue(
  projectId: string,
  projectPath: string,
): Promise<void> {
  const pp = normalizePath(projectPath)
  // Defensive: reset in-memory state (should already be empty via
  // pauseQueue, but clearing again costs nothing).
  queue = []
  activeCount = 0
  taskAbortControllers.clear()
  taskWrittenFiles.clear()
  currentProjectId = projectId
  currentProjectPath = pp

  const saved = await loadQueue(pp, projectId)

  if (saved.length === 0) return

  // Drop any cross-project contamination (shouldn't happen in practice
  // but defends against a corrupt queue file).
  const mine = saved.filter((t) => t.projectId === projectId)
  if (mine.length !== saved.length) {
    console.warn(
      `[Ingest Queue] Dropped ${saved.length - mine.length} cross-project tasks during restore`,
    )
  }

  // Reset any "processing" tasks back to "pending" (interrupted by app close)
  let restored = 0
  for (const task of mine) {
    if (task.status === "processing") {
      task.status = "pending"
      restored++
    }
  }

  queue = mine
  await saveQueue(pp)

  const pending = queue.filter((t) => t.status === "pending").length
  const failed = queue.filter((t) => t.status === "failed").length

  if (pending > 0 || restored > 0) {
    console.log(`[Ingest Queue] Restored: ${pending} pending, ${failed} failed, ${restored} resumed from interrupted`)
    fillSlots(projectId)
  }
}

// ── Processing ────────────────────────────────────────────────────────────

const MAX_RETRIES = 3
/** Max concurrent ingest tasks. >1 allows queue parallelism — each
 *  task's LLM call can run while another is streaming. Shared wiki
 *  files (index/overview/log) use per-file locks (see withFileLock)
 *  to avoid write interleaving. */
const MAX_CONCURRENT = 2
/** Tracks how many tasks are currently in-flight. */
let activeCount = 0

/** Try to fill available concurrency slots from the pending queue. */
function fillSlots(projectId: string): void {
  for (let i = 0; i < MAX_CONCURRENT; i++) {
    processNext(projectId)
  }
}

async function onQueueDrained(projectId: string, projectPath: string): Promise<void> {
  if (!processedSinceDrain) return
  if (currentProjectId !== projectId) return
  processedSinceDrain = false

  sweepAbortController = new AbortController()
  const signal = sweepAbortController.signal

  try {
    const { sweepResolvedReviews } = await import("@/lib/sweep-reviews")
    await sweepResolvedReviews(projectPath, signal)
  } catch (err) {
    console.error("[Ingest Queue] Failed to load sweep-reviews:", err)
  } finally {
    if (sweepAbortController && sweepAbortController.signal === signal) {
      sweepAbortController = null
    }
  }
}

async function processNext(projectId: string): Promise<void> {
  // Guard: don't exceed max concurrent slots.
  if (activeCount >= MAX_CONCURRENT) return
  if (currentProjectId !== projectId) return

  // Reserve a slot synchronously BEFORE any await point so another
  // caller can't slip in and pick the same task.
  activeCount++

  const next = queue.find((t) => t.projectId === projectId && t.status === "pending")
  if (!next) {
    activeCount--
    if (activeCount === 0) {
      const pathAtDrain = currentProjectPath
      onQueueDrained(projectId, pathAtDrain).catch((err) =>
        console.error("[Ingest Queue] sweep failed:", err)
      )
    }
    return
  }

  // Mark as processing BEFORE any async work so concurrent callers
  // don't pick the same task.
  next.status = "processing"

  // Look up the project's current filesystem path from the registry.
  const registryPath = await getProjectPathById(projectId)
  const pp = registryPath ? normalizePath(registryPath) : ""

  // Check we're still active after the registry await.
  if (currentProjectId !== projectId) { activeCount--; return }

  if (!pp) {
    next.status = "failed"
    next.error = "Project not found in registry (was it deleted?)"
    activeCount--
    await saveQueue(currentProjectPath)
    fillSlots(projectId)
    return
  }

  await saveQueue(pp)
  if (currentProjectId !== projectId) { activeCount--; next.status = "pending"; return }

  const llmConfig = useWikiStore.getState().llmConfig

  if (!hasUsableLlm(llmConfig)) {
    next.status = "failed"
    next.error = "LLM not configured — set API key in Settings"
    activeCount--
    await saveQueue(pp)
    fillSlots(projectId)
    return
  }

  const fullSourcePath = isAbsolutePath(next.sourcePath)
    ? normalizePath(next.sourcePath)
    : `${pp}/${next.sourcePath}`

  const pendingCount = queue.filter((t) => t.projectId === projectId && t.status === "pending").length
  console.log(`[Ingest Queue] Processing: ${next.sourcePath} (${pendingCount} remaining, ${activeCount} active)`)

  const abortController = new AbortController()
  taskAbortControllers.set(next.id, abortController)
  taskWrittenFiles.set(next.id, [])

  // Fire-and-forget with processNext chaining so the NEXT task can
  // start while this one's LLM is still streaming.
  ;(async () => {
    try {
      const writtenFiles = await autoIngest(pp, fullSourcePath, llmConfig, abortController.signal, next.folderContext)
      if (currentProjectId !== projectId) return
      taskWrittenFiles.set(next.id, writtenFiles)

      if (writtenFiles.length === 0) {
        throw new Error("Ingest produced no output files")
      }

      // Success: remove from queue
      queue = queue.filter((t) => t.id !== next.id)
      processedSinceDrain = true
      await saveQueue(pp)

      const sourceRel = normalizePath(next.sourcePath)
      if (sourceRel.includes("/raw/sources/scheduled-import/")) {
        try {
          const { writeBackToVault } = await import("@/lib/source-lifecycle")
          await writeBackToVault(pp, next.sourcePath, writtenFiles)
        } catch (err) {
          console.warn(`[Ingest Queue] write-back failed for ${next.sourcePath}:`, err)
        }

        const fullPath = isAbsolutePath(sourceRel) ? sourceRel : `${pp}/${sourceRel}`
        deleteFile(fullPath).catch((err) =>
          console.warn(`[Ingest Queue] failed to clean up temp source: ${fullPath} — ${err}`),
        )
      }

      console.log(`[Ingest Queue] Done: ${next.sourcePath}`)
    } catch (err) {
      if (currentProjectId !== projectId) return
      const message = err instanceof Error ? err.message : String(err)
      next.retryCount++
      next.error = message

      if (next.retryCount >= MAX_RETRIES) {
        next.status = "failed"
        console.log(`[Ingest Queue] Failed (${next.retryCount}x): ${next.sourcePath} — ${message}`)
      } else {
        next.status = "pending"
        console.log(`[Ingest Queue] Error (retry ${next.retryCount}/${MAX_RETRIES}): ${next.sourcePath} — ${message}`)
      }

      await saveQueue(pp)
    }

    taskAbortControllers.delete(next.id)
    taskWrittenFiles.delete(next.id)
    activeCount--
    // Kick the next task. processNext will fill available slots
    // up to MAX_CONCURRENT via its own guard + self-chaining.
    processNext(projectId)
  })()
}
