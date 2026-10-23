// Agent Team — git-backed observation of the working tree.
//
// ── Why git, and not a filesystem walk ─────────────────────────────────────
// `workspace.js` can only observe the scopes a task DECLARED. Git can observe
// what actually changed anywhere in the repository, including files a task was
// not supposed to touch — which is precisely the case conflict detection has to
// catch. It also gives the Boss real diffs to review before integration, which
// is what makes "the Boss inspects the resulting diffs" a fact rather than a
// claim.
//
// ── The baseline rule ─────────────────────────────────────────────────────
// A user's uncommitted work is not a change any subagent made. The first
// observation therefore records a BASELINE of everything already dirty, and every
// later report subtracts it. Without this, an agent gets blamed for the user's
// own half-finished edit, and the Boss is told to "resolve a conflict" that does
// not exist.
//
// ── What this never does ──────────────────────────────────────────────────
// No `git reset`, `checkout`, `clean`, `stash` or `commit`. Every call here is a
// read (`status`, `diff`, `rev-parse`). The orchestrator is not allowed to alter
// history or discard work; `workspace.isDestructiveShell()` is what stops a
// delegated child from doing it either.

import { execFileSync } from 'node:child_process'

/** Whether a git binary is usable at all in this environment. */
let gitAvailableCache

/**
 * Probe for a usable git binary once per process.
 * @returns {boolean}
 */
export function gitAvailable() {
  if (gitAvailableCache !== undefined) return gitAvailableCache
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 5_000 })
    gitAvailableCache = true
  } catch {
    gitAvailableCache = false
  }
  return gitAvailableCache
}

/** Run one read-only git command, returning its stdout or `undefined`. */
function git(cwd, args, options = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: options.timeout ?? 20_000,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
  } catch {
    return undefined
  }
}

/**
 * Whether `cwd` is inside a git work tree.
 * @param {string} cwd
 * @returns {boolean}
 */
export function isGitRepo(cwd) {
  if (!gitAvailable()) return false
  const out = git(cwd, ['rev-parse', '--is-inside-work-tree'])
  return out !== undefined && out.trim() === 'true'
}

/**
 * Parse `git status --porcelain=v1 -z` output into change rows.
 *
 * The `-z` form separates records with NUL and, for renames/copies, emits the
 * source and destination as two consecutive NUL-terminated fields. Getting this
 * wrong silently mislabels every rename, so it is handled explicitly.
 * @param {string} raw
 * @returns {{ path: string, action: 'created'|'modified'|'deleted', index: string, worktree: string }[]}
 */
export function parsePorcelain(raw) {
  const rows = []
  if (typeof raw !== 'string' || raw.length === 0) return rows
  const fields = raw.split('\0')
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]
    if (field.length < 4) continue
    const index = field[0]
    const worktree = field[1]
    const path = field.slice(3)
    // A rename or copy record consumes the following field as its origin.
    if (index === 'R' || index === 'C') i += 1
    rows.push({ path: path.replaceAll('\\', '/'), action: classify(index, worktree), index, worktree })
  }
  return rows
}

/** Map a porcelain status pair onto our three change verbs. */
function classify(index, worktree) {
  const status = `${index}${worktree}`
  if (status.includes('D')) return 'deleted'
  if (status === '??') return 'created'
  if (status.includes('A')) return 'created'
  return 'modified'
}

/**
 * The current dirty set of a work tree, keyed by path, as an ordered list.
 * @param {string} cwd
 * @returns {{ available: boolean, changes: object[], raw?: string }}
 */
export function statusChanges(cwd) {
  if (!isGitRepo(cwd)) return { available: false, changes: [] }
  const raw = git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (raw === undefined) return { available: false, changes: [] }
  return { available: true, changes: parsePorcelain(raw) }
}

/**
 * The pre-existing dirty paths, sorted — the baseline this orchestration must
 * subtract from every later observation.
 * @param {object[]} changes
 * @returns {string[]}
 */
export function baselineOf(changes) {
  return (changes ?? []).map((entry) => String(entry.path)).sort()
}

/**
 * Changes present now that are NOT in the baseline.
 *
 * A path that was already dirty before any agent ran is excluded, even if the
 * agent also touched it: the orchestrator cannot tell the user's edit from the
 * agent's, and silently attributing it would be worse than reporting the
 * ambiguity through `ambiguous`.
 *
 * Both sides accept either a plain path string or a `{ path }` row, because the
 * persisted baseline stores plain strings (cheap) while `statusChanges()` returns
 * rows.
 * @param {(string | { path: string })[]} baseline
 * @param {object[]} current
 * @returns {{ changes: object[], ambiguous: object[] }}
 */
export function subtractBaseline(baseline, current) {
  const basePaths = new Set(
    (baseline ?? [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.path))
      .filter((entry) => typeof entry === 'string')
      .map((entry) => entry.replaceAll('\\', '/')),
  )
  const changes = []
  const ambiguous = []
  for (const entry of current ?? []) {
    const path = String(entry?.path ?? '').replaceAll('\\', '/')
    if (basePaths.has(path)) {
      ambiguous.push(entry)
      continue
    }
    changes.push(entry)
  }
  return { changes, ambiguous }
}

/**
 * A bounded unified diff for review. Truncated hard, because this lands in the
 * Boss's context and a whole-repository diff never does.
 * @param {string} cwd
 * @param {string[]} [paths] - restrict to these paths
 * @param {number} [maxChars]
 * @returns {string}
 */
export function boundedDiff(cwd, paths, maxChars = 24_000) {
  if (!isGitRepo(cwd)) return ''
  const args = ['diff', '--no-color', '--unified=3', 'HEAD']
  if (Array.isArray(paths) && paths.length > 0) args.push('--', ...paths)
  let out = git(cwd, args)
  if (out === undefined || out.trim() === '') {
    // No commits yet, or only untracked files: fall back to the worktree diff.
    out = git(cwd, ['diff', '--no-color', '--unified=3', ...(paths?.length ? ['--', ...paths] : [])])
  }
  if (out === undefined) return ''
  if (out.length <= maxChars) return out
  return `${out.slice(0, maxChars)}\n... [diff truncated at ${maxChars} characters; ${out.length} characters total]`
}

/**
 * The commit the working tree is based on, so a change set can be described
 * precisely later.
 * @param {string} cwd
 * @returns {string | undefined}
 */
export function headCommit(cwd) {
  if (!isGitRepo(cwd)) return undefined
  const out = git(cwd, ['rev-parse', 'HEAD'])
  return out?.trim() || undefined
}
