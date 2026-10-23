// Code workspace — baseline capture and diffing.
//
// ── Where the "original" comes from ───────────────────────────────────────
// There is no git in this workspace, so a diff needs a baseline the feature
// itself remembers. The rule is FIRST SIGHT WINS: the first time the workspace
// sees a file's content — because the browser opened it, or because an agent
// tool call was about to touch it — that content is stored as the baseline and
// later reads never overwrite it. That makes "changes made during the current
// task" mean exactly what it says.
//
// The vault is bounded in files and bytes and evicts oldest-first, because an
// editor that quietly grows to hold a whole repository in memory is a bug.
//
// ── Why a hand-written diff ───────────────────────────────────────────────
// No dependency may be added for the browser bundle, and the host has no diff
// package available. A longest-common-subsequence line diff over hashed lines is
// small enough to write correctly and fast enough for source files. Two honest
// fallbacks keep it from lying:
//   * beyond a cell budget the comparison degrades to a COARSE diff (everything
//     removed, everything added) and says so, rather than producing a wrong
//     minimal edit script;
//   * a missing baseline reports `available: false`, never an empty diff that
//     would read as "unchanged".

/** Context lines kept around each change, matching unified-diff convention. */
const CONTEXT_LINES = 3
/** Above this many DP cells, fall back to a coarse diff instead of allocating. */
const MAX_CELLS = 4_000_000

/**
 * Bounded store of first-seen file contents, keyed by normalised relative path.
 */
export class BaselineVault {
  /**
   * @param {{ maxFiles?: number, maxBytes?: number }} [options]
   */
  constructor(options = {}) {
    this.maxFiles = options.maxFiles ?? 200
    this.maxBytes = options.maxBytes ?? 8 * 1024 * 1024
    /** @type {Map<string, { content: string, at: number, after?: boolean }>} */
    this.entries = new Map()
    this.bytes = 0
  }

  /**
   * Store one baseline if this path has none. Never overwrites.
   * @param {string} path
   * @param {string} content
   * @returns {boolean} whether it was stored
   */
  seed(path, content) {
    if (typeof content !== 'string') return false
    if (this.entries.has(path)) return false
    const size = Buffer.byteLength(content, 'utf8')
    if (size > this.maxBytes) return false
    this.#evictUntil(size)
    this.entries.set(path, { content, at: Date.now() })
    this.bytes += size
    return true
  }

  /**
   * Store the POST-change content of a path that had no baseline.
   *
   * This is the honest fallback for a file created during the task: there was no
   * original, so the diff should say "added", not "unchanged".
   * @param {string} path
   * @param {string} content
   */
  seedAsCreated(path, content) {
    if (typeof content !== 'string') return
    const size = Buffer.byteLength(content, 'utf8')
    if (size > this.maxBytes) return
    this.#evictUntil(size)
    this.entries.set(path, { content: '', at: Date.now(), after: false })
    this.bytes += size
  }

  /** The stored baseline content, or `undefined`. */
  get(path) {
    const entry = this.entries.get(path)
    return entry === undefined ? undefined : entry.content
  }

  /** Whether a baseline exists for this path. */
  has(path) {
    return this.entries.has(path)
  }

  /** Drop one path (used when the workspace is reset). */
  drop(path) {
    const entry = this.entries.get(path)
    if (entry === undefined) return false
    this.bytes -= Buffer.byteLength(entry.content, 'utf8')
    this.entries.delete(path)
    return true
  }

  /** Replace an existing baseline with the current content (after a save). */
  rebase(path, content) {
    this.drop(path)
    this.seed(path, content)
  }

  /** Small stats row for the panel. */
  stats() {
    return { files: this.entries.size, bytes: this.bytes, maxFiles: this.maxFiles, maxBytes: this.maxBytes }
  }

  /** Evict oldest entries until `incoming` bytes fit. */
  #evictUntil(incoming) {
    while (this.entries.size > 0 && (this.entries.size >= this.maxFiles || this.bytes + incoming > this.maxBytes)) {
      const oldest = this.entries.keys().next()
      if (oldest.done === true) break
      this.drop(oldest.value)
    }
  }
}

/** Stable 32-bit hash of one line, so the DP compares integers not strings. */
function hashLine(line) {
  let hash = 0x811c9dc5
  for (let index = 0; index < line.length; index += 1) {
    hash ^= line.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** Split into lines without inventing a trailing empty line for a trailing newline. */
function splitLines(text) {
  const normalised = String(text).replaceAll('\r\n', '\n')
  const lines = normalised.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '' && normalised.endsWith('\n')) lines.pop()
  return lines
}

/**
 * Compute a line diff between two texts.
 *
 * @param {string} before
 * @param {string} after
 * @returns {{
 *   rows: { kind: 'context'|'add'|'del', oldLine: number|null, newLine: number|null, text: string }[],
 *   stats: { added: number, removed: number, hunks: number, contextRows: number },
 *   coarse: boolean,
 * }}
 */
export function diffText(before, after) {
  const oldLines = splitLines(before)
  const newLines = splitLines(after)
  const oldHashes = oldLines.map(hashLine)
  const newHashes = newLines.map(hashLine)

  const cells = (oldLines.length + 1) * (newLines.length + 1)
  if (cells > MAX_CELLS) {
    // Coarse: refuse to produce a minimal edit script we cannot afford.
    const rows = []
    oldLines.forEach((text, index) => rows.push({ kind: 'del', oldLine: index + 1, newLine: null, text }))
    newLines.forEach((text, index) => rows.push({ kind: 'add', oldLine: null, newLine: index + 1, text }))
    return {
      rows,
      stats: { added: newLines.length, removed: oldLines.length, hunks: 1, contextRows: 0 },
      coarse: true,
    }
  }

  const width = newLines.length + 1
  // lcs[i][j] = length of the LCS of oldLines[i..] and newLines[j..]
  const lcs = new Int32Array(cells)
  for (let i = oldLines.length - 1; i >= 0; i -= 1) {
    for (let j = newLines.length - 1; j >= 0; j -= 1) {
      const here = i * width + j
      if (oldHashes[i] === newHashes[j]) {
        lcs[here] = lcs[(i + 1) * width + (j + 1)] + 1
      } else {
        const down = lcs[(i + 1) * width + j]
        const right = lcs[i * width + (j + 1)]
        lcs[here] = down >= right ? down : right
      }
    }
  }

  const rows = []
  let i = 0
  let j = 0
  while (i < oldLines.length && j < newLines.length) {
    if (oldHashes[i] === newHashes[j] && lcs[i * width + j] === lcs[(i + 1) * width + (j + 1)] + 1) {
      rows.push({ kind: 'context', oldLine: i + 1, newLine: j + 1, text: oldLines[i] })
      i += 1
      j += 1
      continue
    }
    const down = lcs[(i + 1) * width + j]
    const right = lcs[i * width + (j + 1)]
    if (down >= right) {
      rows.push({ kind: 'del', oldLine: i + 1, newLine: null, text: oldLines[i] })
      i += 1
    } else {
      rows.push({ kind: 'add', oldLine: null, newLine: j + 1, text: newLines[j] })
      j += 1
    }
  }
  while (i < oldLines.length) {
    rows.push({ kind: 'del', oldLine: i + 1, newLine: null, text: oldLines[i] })
    i += 1
  }
  while (j < newLines.length) {
    rows.push({ kind: 'add', oldLine: null, newLine: j + 1, text: newLines[j] })
    j += 1
  }

  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.kind === 'add') added += 1
    else if (row.kind === 'del') removed += 1
  }

  return { rows, stats: { added, removed, hunks: 0, contextRows: 0 }, coarse: false }
}

/**
 * Collapse a full row list into hunks with context, the shape a unified or
 * side-by-side viewer both need.
 * @param {{ kind: string, oldLine: number|null, newLine: number|null, text: string }[]} rows
 * @returns {object[]}
 */
export function toHunks(rows) {
  const changedAt = []
  rows.forEach((row, index) => {
    if (row.kind !== 'context') changedAt.push(index)
  })
  if (changedAt.length === 0) return []

  // Merge change positions into ranges and pad each with context.
  const ranges = []
  for (const index of changedAt) {
    const start = Math.max(0, index - CONTEXT_LINES)
    const end = Math.min(rows.length - 1, index + CONTEXT_LINES)
    const last = ranges[ranges.length - 1]
    if (last !== undefined && start <= last.end + 1) {
      last.end = Math.max(last.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

  return ranges.map((range) => {
    const slice = rows.slice(range.start, range.end + 1)
    const oldStart = slice.find((row) => row.oldLine !== null)?.oldLine ?? 0
    const newStart = slice.find((row) => row.newLine !== null)?.newLine ?? 0
    return {
      oldStart,
      newStart,
      oldLines: slice.filter((row) => row.oldLine !== null).length,
      newLines: slice.filter((row) => row.newLine !== null).length,
      rows: slice,
    }
  })
}

/**
 * Build a complete diff report for one path.
 * @param {{ path: string, baseline: string | undefined, current: string, maxRows?: number }} input
 * @returns {object}
 */
export function buildDiffReport(input) {
  if (input.baseline === undefined) {
    return {
      path: input.path,
      available: false,
      reason: 'no baseline was captured for this file yet',
      stats: { added: 0, removed: 0, hunks: 0 },
      hunks: [],
      coarse: false,
      truncated: false,
    }
  }
  if (input.baseline === input.current) {
    return {
      path: input.path,
      available: true,
      identical: true,
      stats: { added: 0, removed: 0, hunks: 0 },
      hunks: [],
      coarse: false,
      truncated: false,
    }
  }
  const diff = diffText(input.baseline, input.current)
  const hunks = toHunks(diff.rows)
  const maxRows = input.maxRows ?? 4000
  let truncated = false
  const limited = []
  let emitted = 0
  for (const hunk of hunks) {
    if (emitted >= maxRows) {
      truncated = true
      break
    }
    const room = maxRows - emitted
    const rows = hunk.rows.slice(0, room)
    if (rows.length < hunk.rows.length) truncated = true
    emitted += rows.length
    limited.push({ ...hunk, rows })
  }
  return {
    path: input.path,
    available: true,
    identical: false,
    stats: { ...diff.stats, hunks: hunks.length },
    hunks: limited,
    coarse: diff.coarse,
    truncated,
  }
}
