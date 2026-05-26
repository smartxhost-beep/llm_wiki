import {
  copyFile,
  deleteFile,
  fileExists,
  getFileMd5,
  getFileSize,
  listDirectory,
  preprocessFile,
  readFile,
  writeFileAtomic,
} from "@/commands/fs"
import type { FileNode, WikiProject } from "@/types/wiki"
import { isAbsolutePath, normalizePath } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"
import type { ScheduledImportConfig } from "@/stores/wiki-store"
import {
  loadScheduledImportConfig,
  saveScheduledImportConfig,
} from "@/lib/project-store"
import {
  enqueueSourceIngest,
  isIngestableSourcePath,
} from "@/lib/source-lifecycle"
import { getQueue } from "@/lib/ingest-queue"

interface ImportDb {
  files: Record<string, string>
  lastScan: number | null
}

interface ImportDbStore {
  version: 1
  /**
   * Kept as a map for backward compatibility with early scheduled-import
   * builds. The current UI supports one watched directory per project, so
   * saveImportDb intentionally writes only the active directory key.
   */
  directories: Record<string, ImportDb>
}

type ScanOptions = {
  runId?: number
}

const EMPTY_DB: ImportDb = {
  files: {},
  lastScan: null,
}

let scanTimer: ReturnType<typeof setInterval> | null = null
let scanning = false
let activeRunId = 0

const DB_PATH = ".llm-wiki/scheduled-import-db.json"
const LEGACY_DB_DIR = ".llm-wiki-imported"
const SCHEDULED_IMPORT_DIR = "scheduled-import"
const MAX_SCHEDULED_IMPORT_BYTES = 100 * 1024 * 1024
const SENSITIVE_CONFIG_EXTENSIONS = new Set(["json", "yaml", "yml", "xml"])
const RESERVED_WINDOWS_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
])

function emptyStore(): ImportDbStore {
  return { version: 1, directories: {} }
}

function dbFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${DB_PATH}`
}

function dbDirectoryKey(importPath: string): string {
  const normalized = normalizePath(importPath)
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized
}

function cloneDb(db: ImportDb): ImportDb {
  return {
    files: { ...db.files },
    lastScan: db.lastScan,
  }
}

function isPathInside(path: string, parent: string): boolean {
  const normalizedPath = normalizePath(path)
  const normalizedParent = normalizePath(parent).replace(/\/+$/, "")
  return (
    normalizedPath === normalizedParent ||
    normalizedPath.startsWith(`${normalizedParent}/`)
  )
}

function projectSubpath(projectPath: string, relPath: string): string {
  return `${normalizePath(projectPath)}/${relPath}`
}

function stableSuffix(input: string): string {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36).slice(0, 6)
}

function sanitizePathSegment(segment: string): string {
  let value = segment
    .replace(/[<>:"|?*\x00-\x1F]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()

  if (!value) {
    value = "_"
  }

  const stem = value.split(".")[0]?.toLowerCase() ?? value.toLowerCase()
  if (RESERVED_WINDOWS_NAMES.has(stem)) {
    value = `_${value}`
  }

  return value
}

function appendSuffixToFileName(fileName: string, suffix: string): string {
  const dot = fileName.lastIndexOf(".")
  if (dot > 0) {
    return `${fileName.slice(0, dot)}-${suffix}${fileName.slice(dot)}`
  }
  return `${fileName}-${suffix}`
}

function safeRelativePath(path: string): string {
  const normalized = normalizePath(path)
  const parts = normalized
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
  const safeParts = parts.map(sanitizePathSegment)

  if (safeParts.length === 0) {
    return "_"
  }

  const safePath = safeParts.join("/")
  if (safePath !== parts.join("/")) {
    const last = safeParts[safeParts.length - 1]
    safeParts[safeParts.length - 1] = appendSuffixToFileName(last, stableSuffix(normalized))
  }
  return safeParts.join("/")
}

export function isScheduledImportInternalPath(path: string): boolean {
  const parts = normalizePath(path).split("/")
  return parts.includes(LEGACY_DB_DIR) || parts.includes(".llm-wiki")
}

// ── Ingestion whitelist ──────────────────────────────────────────
// ONLY files under Clippings/ are allowed for ingestion. Everything
// else is rejected. This is the single source of truth — the vault
// CLAUDE.md and wiki-Jason/purpose.md carry the same rule for the
// Claude Code side, and this is the enforcement for the LLM Wiki
// file-watching side.
//
// The Clippings directory may be capitalised differently across
// filesystems; match case-insensitively.
const INGESTION_ALLOWED_DIR = /(^|\/)clippings\//i

// Obsidian vault file patterns that should never be imported as
// source content. These are additional safety nets on top of the
// whitelist — any file that somehow passes the Clippings/ check
// but matches one of these patterns is still rejected.
const OBSIDIAN_EXCLUDE_PATTERNS: RegExp[] = [
  // Obsidian system files
  /(^|\/)\.obsidian\//,
  /(^|\/)\.claude\//,
  /(^|\/)\.claudian\//,
  /(^|\/)\.smart-env\//,
  /(^|\/)\.git\//,
  // Project metadata at vault root (case-insensitive)
  /(^|\/)CLAUDE\.md$/i,
  /(^|\/)claude\.md$/i,
  /(^|\/)SCHEMA\.md$/i,
  /(^|\/)README\.md$/i,
  /(^|\/)skills-lock\.json$/,
  /^\.gitignore$/,
  /^\.DS_Store$/,
  // All index.md and log.md files (auto-generated)
  /(^|\/)index\.md$/,
  /(^|\/)log\.md$/,
  // Daily notes (YYYY-MM-DD.md or YYYY-MM-DD-title.md)
  /\/\d{4}-\d{2}-\d{2}[- ].*\.md$/,
  /^\d{4}-\d{2}-\d{2}\.md$/,
  // Daily / weekly / archive / copilot / work directories
  /(^|\/)daily\//,
  /(^|\/)weekly\//,
  /(^|\/)work\//,
  /(^|\/)archive\//,
  /(^|\/)copilot\//,
  // All files with "模板" or "模版" in filename
  /(^|\/)[^\/]*模[板版][^\/]*\.md$/i,
  // Obsidian template files (Claude Commands / built-in templates)
  /Clip (Web|YouTube) .*\.md$/,
  /^(Emojify|Simplify|Summarize)\.md$/,
  /^(Explain|Fix|Generate|Make|Remove|Rewrite|Translate) .*\.md$/,
  // LLM Wiki project files (anywhere in vault)
  /(^|\/)(purpose|schema)\.md$/,
  // LLM Wiki project directories (exclude entire project tree from source scan).
  // Matches any wiki-* directory that contains .llm-wiki/project.json.
  // When adding a new LLM Wiki project to this vault, name it wiki-<something>
  // and it will be automatically excluded. Non-matching project names must be
  // added manually here.
  /(^|\/)wiki-[\w-]+\//,
  // Image directories
  /(^|\/)images\//,
]

export function shouldSkipScheduledImportFile(
  projectPath: string,
  filePath: string,
): boolean {
  const path = normalizePath(filePath)
  const project = normalizePath(projectPath)
  const name = path.split("/").pop() ?? ""

  if (isScheduledImportInternalPath(path)) {
    return true
  }

  if (isPathInside(path, projectSubpath(project, "wiki"))) {
    return true
  }

  if (isPathInside(path, projectSubpath(project, "raw/sources/.cache"))) {
    return true
  }

  // Compute relative path for whitelist & exclusion checks
  const relativePath = path.startsWith(`${project}/`)
    ? path.slice(project.length + 1)
    : name

  // ── Whitelist: only allow files under Clippings/ ─────────────────
  // This is the primary gate. Check both the full path and the relative
  // path so it works regardless of whether the project path prefix was
  // stripped.  Case-insensitive to handle filesystem differences.
  if (!INGESTION_ALLOWED_DIR.test(path) && !INGESTION_ALLOWED_DIR.test(relativePath)) {
    return true
  }

  // Check Obsidian exclusion patterns (additional safety net)
  for (const pattern of OBSIDIAN_EXCLUDE_PATTERNS) {
    if (pattern.test(relativePath) || pattern.test(name)) {
      return true
    }
  }

  return name.startsWith(".")
}

function isSensitiveConfigFile(path: string): boolean {
  const name = normalizePath(path).split("/").pop() ?? ""
  const ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() : ""
  return Boolean(ext && SENSITIVE_CONFIG_EXTENSIONS.has(ext))
}

export function resolveImportPath(projectPath: string, configPath: string): string {
  const path = normalizePath(configPath || "raw/sources")
  if (isAbsolutePath(path)) {
    return path
  }
  return `${normalizePath(projectPath)}/${path}`
}

export function scheduledImportDestinationForFile(
  projectPath: string,
  importPath: string,
  file: Pick<FileNode, "path" | "name">,
): string {
  const project = normalizePath(projectPath)
  const source = normalizePath(file.path)
  const sourcesRoot = projectSubpath(project, "raw/sources")

  if (isPathInside(source, sourcesRoot)) {
    return source
  }

  const importRoot = normalizePath(importPath).replace(/\/+$/, "")
  const relative =
    source === importRoot || !source.startsWith(`${importRoot}/`)
      ? file.name
      : source.slice(importRoot.length + 1)

  return `${sourcesRoot}/${SCHEDULED_IMPORT_DIR}/${safeRelativePath(relative)}`
}

function collectFiles(nodes: FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (!node.is_dir) {
      files.push(node)
    } else if (node.children) {
      files.push(...collectFiles(node.children))
    }
  }
  return files
}

async function loadDbStore(projectPath: string): Promise<ImportDbStore> {
  const path = dbFilePath(projectPath)
  try {
    if (!(await fileExists(path))) {
      return emptyStore()
    }
    const content = await readFile(path)
    const parsed = JSON.parse(content) as Partial<ImportDbStore>
    if (!parsed.directories || typeof parsed.directories !== "object") {
      return emptyStore()
    }
    return {
      version: 1,
      directories: parsed.directories as Record<string, ImportDb>,
    }
  } catch (err) {
    console.warn("Failed to load scheduled import database:", err)
    return emptyStore()
  }
}

async function loadImportDb(
  projectPath: string,
  importPath: string,
): Promise<ImportDb> {
  const store = await loadDbStore(projectPath)
  const db = store.directories[dbDirectoryKey(importPath)]
  return db ? cloneDb(db) : cloneDb(EMPTY_DB)
}

async function saveImportDb(
  projectPath: string,
  importPath: string,
  db: ImportDb,
): Promise<void> {
  const store: ImportDbStore = {
    version: 1,
    directories: {
      [dbDirectoryKey(importPath)]: cloneDb(db),
    },
  }
  await writeFileAtomic(dbFilePath(projectPath), JSON.stringify(store, null, 2))
}

function isCurrentProject(projectId: string): boolean {
  return useWikiStore.getState().project?.id === projectId
}

function isCurrentRun(projectId: string, runId?: number): boolean {
  return isCurrentProject(projectId) && (runId === undefined || runId === activeRunId)
}

/**
 * Clean up orphaned files in the scheduled-import destination directory:
 * files that are not tracked by the import DB and not in the ingest queue.
 * These are leftovers from prior scans before exclusion rules existed.
 */
async function cleanupScheduledImportDir(
  projectPath: string,
  importRoot: string,
  db: ImportDb,
): Promise<void> {
  const scheduledDir = projectSubpath(projectPath, `raw/sources/${SCHEDULED_IMPORT_DIR}`)
  let tree: FileNode[]
  try {
    tree = await listDirectory(scheduledDir)
  } catch {
    // Directory doesn't exist yet — nothing to clean
    return
  }

  const queuePaths = new Set<string>()
  try {
    for (const task of getQueue()) {
      if (task.status === "pending" || task.status === "processing") {
        const normalized = normalizePath(task.sourcePath)
        queuePaths.add(normalized)
      }
    }
  } catch {
    // Non-critical
  }

  const inQueuePaths = (fp: string): boolean => {
    const rel = normalizePath(fp)
    return queuePaths.has(rel) || queuePaths.has(`raw/sources/${rel}`)
  }

  for (const file of collectFiles(tree)) {
    const filePath = normalizePath(file.path)
    const fileRel = filePath.startsWith(`${scheduledDir}/`)
      ? filePath.slice(scheduledDir.length + 1)
      : file.name

    // Compute what the original vault source path would be
    const sourcePath = `${importRoot.replace(/\/+$/, "")}/${fileRel}`.replace(/\/+/g, "/")

    // Skip deletion if it's in the import DB (tracked as valid) or not excluded
    const sourceKey = normalizePath(sourcePath)
    if (db.files[sourceKey]) {
      continue
    }

    // Skip deletion if it's in the ingest queue
    if (inQueuePaths(fileRel) || inQueuePaths(`raw/sources/${SCHEDULED_IMPORT_DIR}/${fileRel}`)) {
      continue
    }

    // Skip deletion if the source file still exists and would pass exclusions
    try {
      if (await fileExists(sourcePath)) {
        if (!shouldSkipScheduledImportFile(projectPath, sourcePath)) {
          continue
        }
      }
    } catch {
      // source might not exist
    }

    // Orphaned — delete
    try {
      await deleteFile(filePath)
      console.log(`[scheduled-import] cleaned up orphan: ${fileRel}`)
    } catch (err) {
      console.warn(`[scheduled-import] failed to delete orphan ${fileRel}:`, err)
    }
  }

  // Clean up empty directories
  await removeEmptyDirs(scheduledDir)
}

async function removeEmptyDirs(dir: string): Promise<void> {
  try {
    const entries = await listDirectory(dir)
    for (const entry of entries) {
      if (entry.is_dir && entry.children) {
        const childPath = `${dir}/${entry.name}`
        await removeEmptyDirs(childPath)
        try {
          const remaining = await listDirectory(childPath)
          if (remaining.length === 0) {
            await deleteFile(childPath)
          }
        } catch {
          // skip
        }
      }
    }
  } catch {
    // skip
  }
}

export async function scanAndImport(
  project: WikiProject,
  importPath: string,
  options: ScanOptions = {},
): Promise<void> {
  if (!importPath || scanning) return

  scanning = true
  const projectPath = normalizePath(project.path)
  const importRoot = resolveImportPath(projectPath, importPath)

  try {
    if (!isCurrentRun(project.id, options.runId)) {
      return
    }

    const tree = await listDirectory(importRoot)
    const db = await loadImportDb(projectPath, importRoot)
    const nextDb: ImportDb = { files: {}, lastScan: Date.now() }
    const llmConfig = useWikiStore.getState().llmConfig
    const changedFiles: Array<{ key: string; md5: string; destPath: string }> = []

    for (const file of collectFiles(tree)) {
      try {
        const sourcePath = normalizePath(file.path)
        if (
          shouldSkipScheduledImportFile(projectPath, sourcePath) ||
          isSensitiveConfigFile(sourcePath) ||
          !isIngestableSourcePath(sourcePath)
        ) {
          continue
        }

        if (!isCurrentRun(project.id, options.runId)) {
          return
        }

        const size = await getFileSize(sourcePath)
        if (size > MAX_SCHEDULED_IMPORT_BYTES) {
          console.warn(
            `[scheduled-import] skipping ${sourcePath}: ${(size / 1024 / 1024).toFixed(1)} MB exceeds 100 MB limit`,
          )
          continue
        }

        const key = sourcePath
        const md5 = await getFileMd5(sourcePath)

        if (db.files[key] === md5) {
          nextDb.files[key] = md5
          continue
        }

        const destPath = scheduledImportDestinationForFile(projectPath, importRoot, file)
        if (normalizePath(destPath) !== sourcePath) {
          await copyFile(sourcePath, destPath)
        }
        changedFiles.push({ key, md5, destPath })
      } catch (err) {
        console.warn(`[scheduled-import] skipped ${file.path}:`, err)
      }
    }

    if (!isCurrentRun(project.id, options.runId)) {
      return
    }

    if (changedFiles.length > 0) {
      const destPaths = changedFiles.map((file) => file.destPath)
      await Promise.all(destPaths.map((path) => preprocessFile(path).catch(() => {})))
      if (isCurrentRun(project.id, options.runId)) {
        const ids = await enqueueSourceIngest(project, destPaths, llmConfig)
        if (ids.length > 0) {
          for (const file of changedFiles) {
            nextDb.files[file.key] = file.md5
          }
          const projectTree = await listDirectory(projectPath)
          useWikiStore.getState().setFileTree(projectTree)
          useWikiStore.getState().bumpDataVersion()
        } else {
          console.warn("[scheduled-import] LLM is not configured; changed files were not marked imported")
        }
      }
    }

    await saveImportDb(projectPath, importRoot, nextDb)

    // Clean up orphaned files in scheduled-import/ (excluded, deleted source, etc.)
    await cleanupScheduledImportDir(projectPath, importRoot, nextDb)

    const currentConfig = await loadScheduledImportConfig(projectPath)
    if (currentConfig) {
      await saveScheduledImportConfig(projectPath, {
        ...currentConfig,
        lastScan: nextDb.lastScan,
      })
    }

    if (isCurrentProject(project.id) && currentConfig) {
      useWikiStore.getState().setScheduledImportConfig({
        ...currentConfig,
        lastScan: nextDb.lastScan,
      })
    }
  } catch (err) {
    console.error("Scheduled import scan failed:", err)
  } finally {
    scanning = false
  }
}

export function startScheduledImport(
  project: WikiProject,
  config: ScheduledImportConfig,
): void {
  stopScheduledImport()

  if (!config.enabled || !config.path || config.interval <= 0) {
    return
  }

  const runId = ++activeRunId
  const intervalMs = Math.max(1, Math.min(1440, config.interval)) * 60 * 1000

  void scanAndImport(project, config.path, { runId })

  scanTimer = setInterval(() => {
    void scanAndImport(project, config.path, { runId })
  }, intervalMs)
}

export function stopScheduledImport(): void {
  activeRunId += 1
  if (scanTimer) {
    clearInterval(scanTimer)
    scanTimer = null
  }
}
