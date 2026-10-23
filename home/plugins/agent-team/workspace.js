// Agent Team — workspace observation, ownership enforcement and conflict detection.
//
// ── The problem ────────────────────────────────────────────────────────────
// Two implementation subagents running at the same time share ONE working tree.
// There are no per-agent worktrees in this deployment (the sandbox policy is
// `danger-full-access`, and `git worktree` is not guaranteed), so "isolation" has
// to come from three cheaper mechanisms that compose:
//
//   1. DECLARED OWNERSHIP. `graph.js` refuses to make two tasks with overlapping
//      writable globs eligible at the same time. That prevents most collisions
//      before any agent runs.
//   2. OBSERVED CHANGES. Before a task is dispatched its declared scope is
//      snapshotted (size + mtime). After it settles the scope is snapshotted
//      again. What actually changed is compared with what the child *reported*
//      changing, so a child that edited outside its boundary is caught even
//      when it did not say so.
//   3. OVERLAP REPORTING. Two tasks that actually touched the same path are
//      reported to the Boss as a conflict to resolve — never silently merged and
//      never silently discarded.
//
// ── What is deliberately NOT here ─────────────────────────────────────────
// No `git reset`, no `git checkout --`, no `git clean`, no stashing. A user's
// uncommitted work is theirs; an orchestrator that "tidies" the tree to simplify
// a merge has destroyed the thing it was asked to build on. `isDestructiveGit()`
// exists so the plugin can DENY those commands from delegated children, which is
// the only correct posture for an automated agent.

import { matchesAny, normalisePath } from './graph.js'

/** Directories never walked. Walking them would cost more than the feature is worth. */
const SKIP_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  '.pnpm',
  'dist',
  'build',
  'out',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.gradle',
])

/**
 * Snapshot the state of the files matching a set of globs.
 *
 * The snapshot is `{ path -> { size, token } }` for existing files. `token` is
 * the backend's opaque freshness token (`FsInfo.version`), which changes when
 * the content changes — a content hash in practice, which is strictly better
 * than an mtime for detecting "did this really change".
 *
 * @param {object} adapter - filesystem adapter (see index.js)
 * @param {string[]} globs - ownership globs to observe
 * @param {{ maxFiles?: number, signal?: AbortSignal, include?: RegExp }} [options]
 * @returns {Promise<Map<string, { size: number, token: string }>>}
 */
export async function snapshotScope(adapter, globs, options = {}) {
  const maxFiles = options.maxFiles ?? 4_000
  const snapshot = new Map()
  if (!Array.isArray(globs) || globs.length === 0) return snapshot

  const roots = new Set()
  for (const glob of globs) {
    const normalised = normalisePath(glob)
    if (!/[*?]/.test(normalised)) {
      // A wildcard-free ownership entry names ONE path, not a directory to walk.
      // Walking it would call listDir on a file and silently observe nothing,
      // which reads as "this task changed nothing" for every task that owns an
      // exact file — the common case.
      try {
        const info = await adapter.stat(normalised)
        if (info !== undefined) {
          snapshot.set(normalised, { size: info.size ?? 0, token: String(info.token ?? info.size ?? '') })
        }
      } catch {
        // Absent before the run: the diff reports it as `created` if it appears.
      }
      continue
    }
    const wildcard = normalised.search(/[*?]/)
    const base = normalised.slice(0, normalised.lastIndexOf('/', wildcard) + 1)
    roots.add(base === '' ? '.' : base.replace(/\/$/, ''))
  }

  let visited = 0
  const walk = async (directory) => {
    if (visited >= maxFiles) return
    if (options.signal?.aborted === true) return
    let entries
    try {
      entries = await adapter.listDir(directory)
    } catch {
      // An unreadable or non-existent directory contributes nothing; the target
      // may be a brand-new file whose parent does not exist yet.
      return
    }
    for (const entry of entries) {
      if (visited >= maxFiles) return
      if (entry.isDirectory === true) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        await walk(joinPosix(directory, entry.name))
        continue
      }
      if (entry.isFile !== true) continue
      const path = normalisePath(joinPosix(directory, entry.name))
      if (!matchesAny(path, globs)) continue
      visited += 1
      try {
        const info = await adapter.stat(path)
        if (info === undefined) continue
        snapshot.set(path, { size: info.size ?? 0, token: String(info.token ?? info.size ?? '') })
      } catch {
        // A file that vanished mid-walk is simply absent from the snapshot.
      }
    }
  }

  for (const root of roots) await walk(root)
  return snapshot
}

/** Join two POSIX-ish path segments without producing a doubled separator. */
function joinPosix(left, right) {
  if (left === '' || left === '.') return right
  return `${left.replace(/\/+$/, '')}/${right}`
}

/**
 * Compare two snapshots and return the changes.
 * @param {Map<string, { size: number, token: string }>} before
 * @param {Map<string, { size: number, token: string }>} after
 * @returns {{ path: string, action: 'created'|'modified'|'deleted' }[]}
 */
export function diffSnapshots(before, after) {
  const changes = []
  for (const [path, info] of after) {
    const previous = before.get(path)
    if (previous === undefined) {
      changes.push({ path, action: 'created' })
      continue
    }
    if (previous.size !== info.size || previous.token !== info.token) {
      changes.push({ path, action: 'modified' })
    }
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changes.push({ path, action: 'deleted' })
  }
  changes.sort((left, right) => left.path.localeCompare(right.path))
  return changes
}

/**
 * Paths that more than one task changed. This is the observed form of a
 * conflict: the plan said the scopes were disjoint, but reality disagreed.
 * @param {{ taskId: string, files: { path: string, action: string }[] }[]} taskChanges
 * @returns {{ path: string, tasks: string[], actions: string[] }[]}
 */
export function overlappingEdits(taskChanges) {
  const byPath = new Map()
  for (const entry of taskChanges) {
    for (const file of entry.files ?? []) {
      const path = normalisePath(file.path)
      if (path === '') continue
      const record = byPath.get(path) ?? { path, tasks: new Set(), actions: new Set() }
      record.tasks.add(entry.taskId)
      record.actions.add(file.action)
      byPath.set(path, record)
    }
  }
  const overlaps = []
  for (const record of byPath.values()) {
    if (record.tasks.size < 2) continue
    overlaps.push({
      path: record.path,
      tasks: [...record.tasks].sort(),
      actions: [...record.actions].sort(),
    })
  }
  overlaps.sort((left, right) => left.path.localeCompare(right.path))
  return overlaps
}

/**
 * Files a task changed that lie outside its declared writable globs.
 *
 * A child that reports its own violation is rare; a child that makes one and
 * reports nothing is the case this catches.
 * @param {{ path: string, action: string }[]} changes
 * @param {string[]} writableGlobs
 * @returns {{ path: string, action: string }[]}
 */
export function boundaryViolations(changes, writableGlobs) {
  if (!Array.isArray(writableGlobs) || writableGlobs.length === 0) return []
  const outside = []
  for (const change of changes) {
    if (matchesAny(change.path, writableGlobs)) continue
    outside.push(change)
  }
  return outside
}

/**
 * Compare what a child REPORTED changing against what actually changed in its
 * declared scope.
 *
 * Two independent discrepancies matter:
 *   `unreported` — the tree changed but the child did not say so. The Boss
 *                  cannot review a change it does not know about.
 *   `phantom`    — the child said it changed a file that did not change. Often a
 *                  harmless mislabel, but it can also mean the child believed it
 *                  edited something it did not, which invalidates its evidence.
 * @param {{ path: string, action: string }[]} reported
 * @param {{ path: string, action: string }[]} observed
 * @returns {{ unreported: object[], phantom: object[] }}
 */
export function reconcileChanges(reported, observed) {
  const reportedPaths = new Set((reported ?? []).map((entry) => normalisePath(entry.path)))
  const observedPaths = new Set((observed ?? []).map((entry) => normalisePath(entry.path)))
  return {
    unreported: (observed ?? []).filter((entry) => !reportedPaths.has(normalisePath(entry.path))),
    phantom: (reported ?? []).filter((entry) => !observedPaths.has(normalisePath(entry.path))),
  }
}

/**
 * Classify a shell command line for operations that would destroy work the
 * orchestrator does not own.
 *
 * This is intentionally a DENY list of specific destructive verbs rather than an
 * allow list of "safe" commands: the harness's own sandbox and approval stack is
 * the real boundary, and this layer must not attempt to re-implement it. It only
 * closes the one gap delegation creates — a child that decides the working tree
 * is dirty and "fixes" it.
 * @param {string} command
 * @returns {{ destructive: boolean, reason?: string, verb?: string }}
 */
export function isDestructiveShell(command) {
  const text = String(command ?? '')
  if (text.trim() === '') return { destructive: false }
  const rules = [
    { pattern: /\bgit\s+reset\s+(?:--hard|--merge|--keep)\b/i, verb: 'git reset --hard', reason: 'discards uncommitted work' },
    { pattern: /\bgit\s+clean\b/i, verb: 'git clean', reason: 'deletes untracked files' },
    { pattern: /\bgit\s+checkout\s+(?:--\s+)?\./i, verb: 'git checkout .', reason: 'reverts modified files' },
    { pattern: /\bgit\s+restore\s+(?:--staged\s+)?\./i, verb: 'git restore .', reason: 'reverts modified files' },
    { pattern: /\bgit\s+stash\s+(?:drop|clear)\b/i, verb: 'git stash drop', reason: 'deletes saved work' },
    { pattern: /\bgit\s+push\s+.*(?:--force|-f)\b/i, verb: 'git push --force', reason: 'rewrites published history' },
    { pattern: /\bgit\s+branch\s+-D\b/i, verb: 'git branch -D', reason: 'force-deletes a branch' },
    { pattern: /\brm\s+-rf\s+(?:\/|~|\$HOME|[A-Za-z]:\\)/i, verb: 'rm -rf of a root path', reason: 'deletes a filesystem root' },
    { pattern: /\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force[^\n]*\b(?:C:\\|~|\/)\s*$/i, verb: 'Remove-Item -Recurse -Force on a root', reason: 'deletes a filesystem root' },
  ]
  for (const rule of rules) {
    if (rule.pattern.test(text)) {
      return { destructive: true, verb: rule.verb, reason: rule.reason }
    }
  }
  return { destructive: false }
}

/**
 * A stable, human-readable summary of a change set, bounded so a large diff does
 * not blow up the Boss's context.
 * @param {{ path: string, action: string }[]} changes
 * @param {number} [limit]
 * @returns {string}
 */
export function summariseChanges(changes, limit = 40) {
  if (!Array.isArray(changes) || changes.length === 0) return '(no files changed)'
  const shown = changes.slice(0, limit)
  const lines = shown.map((entry) => `${entry.action.padEnd(8)} ${entry.path}`)
  if (changes.length > shown.length) lines.push(`... and ${changes.length - shown.length} more`)
  return lines.join('\n')
}
