// Code workspace — the workspace-jailed file layer.
//
// ── The two things this module exists to guarantee ─────────────────────────
//
// 1. A PATH CANNOT ESCAPE THE WORKSPACE. Every path the browser sends is
//    resolved against the session's workspace root and then re-checked, because
//    a browser is not a trusted caller: `../../.dsh/.credentials.yaml` must be
//    refused even though the process could read it.
//
// 2. A SAVE CANNOT SILENTLY OVERWRITE THE AGENT. Reads return a `version` token
//    (the filesystem backend's `dev:ino:size:mtimeNs:ctimeNs`, which changes on
//    every write). A save must present the version it was based on; if the file
//    changed underneath — because the agent edited it, or the user has two
//    tabs open — the save is refused with the current content so the UI can show
//    a real conflict instead of winning a race.
//
// ── Why `ctx.fs` and not `node:fs` ────────────────────────────────────────
// The harness already owns filesystem policy: the sandbox policy, the
// observation policy that requires a read before an agent write, and the
// `fs/observed` bookkeeping that keeps those consistent across sessions. Reading
// and writing through `ctx.fs` means this feature inherits all of it instead of
// tunnelling around it. Raw `node:fs` is used only for the directory watcher,
// which has no service equivalent.

import { watch } from 'node:fs'
import { basename, extname, posix as pathPosix } from 'node:path'

/** Files that must never be served, whatever their path looks like. */
const SECRET_BASENAMES = new Set([
  '.env',
  '.netrc',
  '.npmrc',
  '.pgpass',
  '.git-credentials',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials',
  '.credentials.yaml',
  'secrets.yml',
  'secrets.yaml',
  'secrets.json',
])

/** Extensions that are almost always private key material or a key store. */
const SECRET_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.pfx',
  '.p12',
  '.jks',
  '.keystore',
  '.asc',
  '.ppk',
])

/** Directory names never walked, listed, or searched: noise and huge. */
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
  '.idea',
])

/** Extension → a language hint the client can highlight with. */
const LANGUAGE_BY_EXTENSION = new Map([
  ['.js', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'], ['.jsx', 'javascript'],
  ['.ts', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'], ['.tsx', 'typescript'],
  ['.json', 'json'], ['.jsonc', 'json'], ['.md', 'markdown'], ['.markdown', 'markdown'],
  ['.css', 'css'], ['.scss', 'css'], ['.html', 'html'], ['.htm', 'html'],
  ['.py', 'python'], ['.sh', 'shell'], ['.bash', 'shell'], ['.ps1', 'powershell'], ['.psm1', 'powershell'],
  ['.yml', 'yaml'], ['.yaml', 'yaml'], ['.toml', 'toml'], ['.sql', 'sql'],
  ['.java', 'java'], ['.c', 'c'], ['.h', 'c'], ['.cpp', 'cpp'], ['.hpp', 'cpp'], ['.cs', 'csharp'],
  ['.go', 'go'], ['.rs', 'rust'], ['.rb', 'ruby'], ['.php', 'php'], ['.lua', 'lua'],
])

/** Error with a stable code so the HTTP layer can map it to a status. */
export class WorkspaceError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

/**
 * Normalise a browser-supplied relative path to a POSIX form with no leading
 * slash.
 *
 * `..` is RESOLVED, not merely rejected: `a/b/../c` is a legitimate request that
 * means `a/c`, and refusing it would be an unhelpful surprise. It is refused
 * only when it would climb above the workspace root, and the caller's containment
 * check re-verifies the resulting absolute path anyway — defence in depth, since
 * this is the boundary a browser-supplied string crosses.
 * @param {string} input
 * @returns {string}
 */
export function normaliseRelative(input) {
  const raw = String(input ?? '').replaceAll('\\', '/').trim()
  const segments = []
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.length === 0) {
        throw new WorkspaceError('path-escape', `path "${raw}" leaves the workspace root`)
      }
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.join('/')
}

/**
 * Whether a relative path names credential-shaped material.
 *
 * The `.env` prefix is tested FIRST: `.env` itself is also in the basename set,
 * and reporting it as "a credential file name" would hide the more useful reason.
 */
export function secretReason(relativePath) {
  const path = String(relativePath).replaceAll('\\', '/')
  const name = basename(path).toLowerCase()
  if (name.startsWith('.env')) return '".env*" holds environment secrets'
  if (SECRET_BASENAMES.has(name)) return `"${name}" is a credential file name`
  const extension = extname(name)
  if (SECRET_EXTENSIONS.has(extension)) return `"${extension}" files usually hold private keys`
  if (/(^|\/)(secrets?|credentials?)(\.|\/|$)/i.test(path)) return 'the path names secrets'
  return null
}

/** Whether a directory should be skipped entirely. */
export function isSkippedDirectory(name) {
  return SKIP_DIRECTORIES.has(String(name).toLowerCase())
}

/** Guess a language id from a path. */
export function languageOf(relativePath) {
  return LANGUAGE_BY_EXTENSION.get(extname(String(relativePath)).toLowerCase()) ?? 'text'
}

/** Whether content looks binary (a NUL byte in the first 8 KiB). */
export function looksBinary(text) {
  if (typeof text !== 'string') return false
  const probe = text.length > 8192 ? text.slice(0, 8192) : text
  return probe.includes('\u0000')
}

/**
 * One session's workspace. Holds no file content: it is a thin, policy-aware
 * view over `ctx.fs` plus the root every path is jailed to.
 */
export class Workspace {
  /**
   * @param {object} options
   * @param {string} options.root - absolute workspace root (the session cwd)
   * @param {any} options.fs - the `ctx.fs` service
   * @param {any} [options.sandboxPolicy] - the `ctx.sandboxPolicy` service
   * @param {(target: any, payload: object) => void} [options.observe] - emits `fs/observed`
   * @param {object} [options.logger]
   * @param {object} [options.limits]
   */
  constructor(options) {
    this.root = String(options.root)
    this.fs = options.fs
    this.sandboxPolicy = options.sandboxPolicy
    /**
     * The owning Session, when one is live.
     *
     * It must be handed to the sandbox policy: `resolve({ session })` makes the
     * session's IMMUTABLE CWD the write boundary. Resolving without it falls back
     * to the deployment's agentless root, so a write that is plainly inside the
     * workspace gets denied as "file access denied under workspace-write mode".
     * That is exactly how the first dashboard save failed.
     */
    this.session = options.session
    this.observe = options.observe ?? (() => {})
    this.logger = options.logger ?? { warn() {}, info() {} }
    this.limits = {
      maxFileBytes: 2 * 1024 * 1024,
      /** Per-directory entry cap, so one huge folder cannot hang the tree. */
      maxEntriesPerDirectory: 500,
      maxTreeEntries: 4000,
      maxSearchFiles: 3000,
      maxSearchHits: 400,
      ...(options.limits ?? {}),
    }
    /** Absolute root with a trailing separator, for the containment check. */
    this.rootPrefix = normaliseAbsolute(this.root).replace(/\/+$/, '') + '/'
  }

  /**
   * Resolve a browser-supplied relative path to an absolute path inside the
   * workspace, or throw.
   * @param {string} relativePath
   * @returns {string} normalised absolute path
   */
  resolveSafe(relativePath) {
    const relative = normaliseRelative(relativePath)
    const absolute = normaliseAbsolute(relative === '' ? this.root : `${this.root}/${relative}`)
    if (absolute !== normaliseAbsolute(this.root) && !absolute.startsWith(this.rootPrefix)) {
      throw new WorkspaceError('path-escape', `path "${relativePath}" resolves outside the workspace`)
    }
    return relative
  }

  /** Absolute OS path for a normalised relative path. */
  absoluteOf(relative) {
    return relative === '' ? this.root : `${this.root.replaceAll('\\', '/')}/${relative}`
  }

  /** The `ctx.fs` target for a normalised relative path. */
  async targetOf(relative) {
    return this.fs.resolve(this.absoluteOf(relative), { cwd: this.root })
  }

  /** The sandbox policy used for writes from the dashboard. */
  async policyFor() {
    if (this.sandboxPolicy === undefined) return undefined
    try {
      return this.sandboxPolicy.resolve(this.session === undefined ? {} : { session: this.session })
    } catch {
      return undefined
    }
  }

  /**
   * List one directory. Bounded, sorted directories-first then by name.
   * @param {string} relativePath
   * @returns {Promise<{ path: string, entries: object[], truncated: boolean }>}
   */
  async list(relativePath) {
    const relative = this.resolveSafe(relativePath)
    const target = await this.targetOf(relative)
    let entries
    try {
      entries = await this.fs.listDir(target)
    } catch (error) {
      throw new WorkspaceError('unreadable', `cannot list "${relative || '.'}": ${error?.message ?? error}`)
    }
    const rows = []
    let truncated = false
    for (const entry of entries) {
      if (rows.length >= this.limits.maxEntriesPerDirectory) {
        truncated = true
        break
      }
      if (isSkippedDirectory(entry.name)) continue
      const childRelative = relative === '' ? entry.name : `${relative}/${entry.name}`
      const blocked = entry.type === 'file' ? secretReason(childRelative) : null
      rows.push({
        name: entry.name,
        path: childRelative,
        type: entry.type === 'directory' ? 'directory' : entry.type === 'file' ? 'file' : 'other',
        size: entry.size ?? null,
        blocked: blocked !== null,
        blockedReason: blocked,
      })
    }
    rows.sort((left, right) => {
      const leftDir = left.type === 'directory' ? 0 : 1
      const rightDir = right.type === 'directory' ? 0 : 1
      if (leftDir !== rightDir) return leftDir - rightDir
      return left.name.localeCompare(right.name)
    })
    return { path: relative, entries: rows, truncated }
  }

  /**
   * Whether a path currently exists, and what it is.
   *
   * Separate from `read` on purpose: the change list needs existence for many
   * paths at once, and reading every one of them just to learn it was deleted
   * would read the whole working tree.
   * @param {string} relativePath
   * @returns {Promise<{ exists: boolean, type?: string, size?: number, version?: string }>}
   */
  async statOf(relativePath) {
    const relative = this.resolveSafe(relativePath)
    let target
    try {
      target = await this.targetOf(relative)
    } catch {
      return { exists: false }
    }
    try {
      const info = await this.fs.stat(target)
      if (info === undefined) return { exists: false }
      return { exists: true, type: info.type, size: Number(info.size ?? 0), version: String(info.version) }
    } catch {
      return { exists: false }
    }
  }

  /**
   * Read one file for display.
   * @param {string} relativePath
   * @returns {Promise<object>}
   */
  async read(relativePath) {
    const relative = this.resolveSafe(relativePath)
    if (relative === '') throw new WorkspaceError('is-directory', 'the workspace root is a directory')
    const blocked = secretReason(relative)
    if (blocked !== null) {
      throw new WorkspaceError('secret-file', `refusing to display ${relative}: ${blocked}`)
    }
    const target = await this.targetOf(relative)
    let info
    try {
      info = await this.fs.stat(target)
    } catch (error) {
      throw new WorkspaceError('unreadable', `cannot stat "${relative}": ${error?.message ?? error}`)
    }
    if (info === undefined) throw new WorkspaceError('not-found', `"${relative}" does not exist`)
    if (info.type !== 'file') {
      throw new WorkspaceError('not-a-file', `"${relative}" is a ${info.type}, not a regular file`)
    }
    const size = Number(info.size ?? 0)
    if (size > this.limits.maxFileBytes) {
      return {
        path: relative,
        tooLarge: true,
        size,
        limit: this.limits.maxFileBytes,
        version: String(info.version),
        language: languageOf(relative),
        content: '',
        binary: false,
      }
    }
    let content
    try {
      content = await this.fs.readText(target)
    } catch (error) {
      throw new WorkspaceError('unreadable', `cannot read "${relative}": ${error?.message ?? error}`)
    }
    const binary = looksBinary(content)
    return {
      path: relative,
      content: binary ? '' : content,
      binary,
      tooLarge: false,
      size,
      version: String(info.version),
      language: languageOf(relative),
    }
  }

  /**
   * Write one file, refusing to clobber a concurrent change.
   *
   * `expectedVersion` is the token the client received with the content it
   * edited. Omitted means "this is a new file" — if it exists, that is a
   * conflict too.
   * @param {string} relativePath
   * @param {string} content
   * @param {string | null | undefined} expectedVersion
   * @returns {Promise<{ path: string, version: string, size: number, created: boolean }>}
   */
  async write(relativePath, content, expectedVersion) {
    const relative = this.resolveSafe(relativePath)
    if (relative === '') throw new WorkspaceError('invalid-path', 'a file path is required')
    const blocked = secretReason(relative)
    if (blocked !== null) {
      throw new WorkspaceError('secret-file', `refusing to write ${relative}: ${blocked}`)
    }
    if (typeof content !== 'string') {
      throw new WorkspaceError('invalid-body', 'content must be a string')
    }
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > this.limits.maxFileBytes) {
      throw new WorkspaceError(
        'too-large',
        `refusing to write ${bytes} bytes; the limit is ${this.limits.maxFileBytes}`,
      )
    }
    const target = await this.targetOf(relative)
    let info
    try {
      info = await this.fs.stat(target)
    } catch {
      info = undefined
    }

    // The conflict check. This is the whole reason a save carries a version.
    if (info !== undefined) {
      if (info.type !== 'file') {
        throw new WorkspaceError('not-a-file', `"${relative}" is a ${info.type}, not a regular file`)
      }
      const currentVersion = String(info.version)
      if (expectedVersion === null || expectedVersion === undefined || expectedVersion === '') {
        throw new WorkspaceError(
          'stale',
          `"${relative}" already exists; open it first so the save is based on its current content`,
          { version: currentVersion },
        )
      }
      if (expectedVersion !== currentVersion) {
        throw new WorkspaceError(
          'stale',
          `"${relative}" changed while you were editing it. Nothing was written.`,
          { version: currentVersion },
        )
      }
    } else if (expectedVersion !== null && expectedVersion !== undefined && expectedVersion !== '') {
      throw new WorkspaceError('not-found', `"${relative}" no longer exists; it was deleted after you opened it`)
    }

    const policy = await this.policyFor()
    let outcome
    try {
      outcome = await this.fs.writeText(target, content, undefined, undefined, policy)
    } catch (error) {
      throw new WorkspaceError('write-failed', `cannot write "${relative}": ${error?.message ?? error}`)
    }
    const version = String(outcome?.version ?? '')
    // Tell the harness the file was observed at this version, so an agent's
    // read-before-write policy stays consistent with what is on disk now.
    try {
      this.observe(target, { kind: 'present', version })
    } catch {
      // Observation bookkeeping is best-effort; the write already succeeded.
    }
    return { path: relative, version, size: bytes, created: info === undefined }
  }

  /**
   * Search filenames and file contents, bounded.
   * @param {string} query
   * @param {{ mode?: 'files' | 'text', signal?: AbortSignal, caseSensitive?: boolean }} [options]
   */
  async search(query, options = {}) {
    const needle = String(query ?? '')
    if (needle.trim() === '') {
      throw new WorkspaceError('invalid-query', 'a non-empty query is required')
    }
    const mode = options.mode === 'text' ? 'text' : 'files'
    const caseSensitive = options.caseSensitive === true
    const lowered = needle.toLowerCase()
    const hits = { files: [], text: [] }
    let scanned = 0
    let truncated = false

    const walk = async (relative) => {
      if (truncated) return
      if (options.signal?.aborted === true) return
      let listing
      try {
        listing = await this.list(relative)
      } catch {
        return
      }
      for (const entry of listing.entries) {
        if (truncated) return
        if (scanned >= this.limits.maxSearchFiles) {
          truncated = true
          return
        }
        if (entry.type === 'directory') {
          await walk(entry.path)
          continue
        }
        if (entry.type !== 'file' || entry.blocked) continue
        scanned += 1
        const nameMatches = caseSensitive
          ? entry.name.includes(needle)
          : entry.name.toLowerCase().includes(lowered)
        if (mode === 'files') {
          if (nameMatches) {
            hits.files.push({ path: entry.path, name: entry.name, size: entry.size })
            if (hits.files.length >= this.limits.maxSearchHits) truncated = true
          }
          continue
        }
        if (nameMatches) hits.files.push({ path: entry.path, name: entry.name, size: entry.size })
        let file
        try {
          file = await this.read(entry.path)
        } catch {
          continue
        }
        if (file.binary || file.tooLarge) continue
        const lines = file.content.split('\n')
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index]
          const matched = caseSensitive ? line.includes(needle) : line.toLowerCase().includes(lowered)
          if (!matched) continue
          hits.text.push({
            path: entry.path,
            line: index + 1,
            column: (caseSensitive ? line.indexOf(needle) : line.toLowerCase().indexOf(lowered)) + 1,
            preview: line.length > 400 ? `${line.slice(0, 400)}…` : line,
          })
          if (hits.text.length >= this.limits.maxSearchHits) {
            truncated = true
            return
          }
        }
      }
    }

    await walk('')
    return { query: needle, mode, scanned, truncated, ...hits }
  }
}

/** Normalise an absolute path to forward slashes without resolving symlinks. */
export function normaliseAbsolute(input) {
  return String(input).replaceAll('\\', '/').replace(/\/+/g, '/')
}

/**
 * Watch a workspace for changes and report them, coalesced.
 *
 * `fs.watch({recursive:true})` is the only dependency-free way to learn that a
 * file changed on disk without polling, and it is what makes "no page refresh
 * needed" true. Events arrive in bursts (an editor save is often a rename plus a
 * write), so they are coalesced into one notification per path per window, and
 * ignored directories are dropped here rather than in the UI.
 *
 * @param {object} options
 * @param {string} options.root
 * @param {(change: { path: string, kind: string }) => void} options.onChange
 * @param {object} [options.logger]
 * @param {number} [options.debounceMs]
 * @returns {{ close: () => void, healthy: boolean }}
 */
export function watchWorkspace(options) {
  const logger = options.logger ?? { warn() {}, info() {} }
  const debounceMs = options.debounceMs ?? 120
  const pending = new Map()
  let timer = null
  let closed = false

  const flush = () => {
    timer = null
    if (closed) return
    const batch = [...pending.entries()]
    pending.clear()
    for (const [path, kind] of batch) {
      try {
        options.onChange({ path, kind })
      } catch (error) {
        logger.warn('[code-workspace] change listener failed: %s', error?.message ?? String(error))
      }
    }
  }

  let watcher
  try {
    watcher = watch(options.root, { recursive: true }, (_eventType, filename) => {
      if (closed || filename === null || filename === undefined) return
      const path = String(filename).replaceAll('\\', '/')
      const segments = path.split('/')
      for (let index = 0; index < segments.length; index += 1) {
        if (isSkippedDirectory(segments[index])) return
      }
      if (secretReason(path) !== null) return
      pending.set(path, _eventType === 'rename' ? 'renamed' : 'modified')
      if (timer === null) timer = setTimeout(flush, debounceMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
  } catch (error) {
    logger.warn('[code-workspace] cannot watch %s: %s', options.root, error?.message ?? String(error))
    return { close() {}, healthy: false }
  }

  return {
    healthy: true,
    close() {
      closed = true
      if (timer !== null) clearTimeout(timer)
      try {
        watcher.close()
      } catch {
        // Already closed.
      }
    },
  }
}

/** Join a relative path onto a directory for display. */
export function joinDisplay(directory, name) {
  return pathPosix.join(directory === '' ? '.' : directory, name)
}
