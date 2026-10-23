// Code workspace — agent activity and command tracking.
//
// ── What this answers ────────────────────────────────────────────────────
// "What is the agent doing right now, and what did it just run?" The harness
// already emits both edges of every tool call (`tools/pre-execute` before
// dispatch, `tools/result` after), so this module is a fold over those events:
// correlate by call id, classify the tool, keep bounded rings, and derive a
// single coarse activity for the header.
//
// ── Why not read the session log ─────────────────────────────────────────
// The log is authoritative but only after the fact, and re-folding it on every
// request would compete with the conversation view for the same data. Live
// events give the running/finished distinction for free, which is exactly what
// the execution panel has to show.
//
// ── The honest limit ─────────────────────────────────────────────────────
// stdout of a command that is STILL running is not observable through this
// seam: the result content arrives once, at completion. So a running command is
// reported as running (with its command line and start time) and its output
// appears when it finishes. Nothing here fabricates intermediate output.

/** Tools that execute a command line. */
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'terminal'])
/** Tools that change a file. */
const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor', 'apply_patch'])
/** Tools that only read files or search. */
const READ_TOOLS = new Set(['read', 'glob', 'grep', 'list'])
/** Tool-name prefix for the browser MCP server. */
const BROWSER_PREFIX = 'mcp__browser__'

/** A best-effort test/build classifier over a command line. */
const TEST_PATTERNS = [
  { re: /\bnode\s+--test\b|\bnode\s+-t\b/, kind: 'test' },
  { re: /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/, kind: 'test' },
  { re: /\bvitest\b|\bjest\b|\bmocha\b|\bpytest\b|\bphpunit\b|\bcargo\s+test\b|\bgo\s+test\b/, kind: 'test' },
  { re: /\b(?:npm|pnpm|yarn|bun)\s+run\s+build\b|\btsc\b|\btsdown\b|\bwebpack\b|\bvite\s+build\b|\bcargo\s+build\b/, kind: 'build' },
  { re: /\b(?:npm|pnpm|yarn|bun)\s+run\s+lint\b|\beslint\b|\bprettier\b|\bruff\b|\bflake8\b/, kind: 'lint' },
]

/** Classify one command line into `test` | `build` | `lint` | `command`. */
export function classifyCommand(command) {
  const text = String(command ?? '')
  for (const pattern of TEST_PATTERNS) {
    if (pattern.re.test(text)) return pattern.kind
  }
  return 'command'
}

/** Pull an exit code out of a result's text or metadata, when it is stated. */
export function extractExitCode(text, meta) {
  const fromMeta = meta?.exitCode ?? meta?.code
  if (Number.isFinite(fromMeta)) return Number(fromMeta)
  const match = /exit(?:\s+code)?[:\s]+(-?\d+)/i.exec(String(text ?? ''))
  if (match !== null) return Number(match[1])
  return undefined
}

/** The file a tool call targets, when the arguments name one. */
export function targetPathOf(name, args) {
  if (args === null || typeof args !== 'object') return undefined
  if (WRITE_TOOLS.has(name) || name === 'read') {
    const value = args.file_path ?? args.path
    if (typeof value === 'string' && value.length > 0) return value.replaceAll('\\', '/')
  }
  if (name === 'grep' || name === 'glob') {
    const value = args.path ?? args.pattern
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** Map one tool name onto the activity verb the header shows. */
export function activityVerbOf(name, args) {
  if (SHELL_TOOLS.has(name)) {
    const command = String(args?.command ?? '')
    const kind = classifyCommand(command)
    if (kind === 'test') return 'running tests'
    if (kind === 'build') return 'building'
    if (kind === 'lint') return 'linting'
    return 'running a command'
  }
  if (WRITE_TOOLS.has(name)) return 'editing code'
  if (name === 'read') return 'reading a file'
  if (name === 'grep' || name === 'glob') return 'searching the project'
  if (typeof name === 'string' && name.startsWith(BROWSER_PREFIX)) return 'using the browser'
  if (name === 'todo_write') return 'planning'
  if (name === 'subagent' || name === 'subagent_fork') return 'delegating work'
  if (name === 'team_dispatch' || name === 'team_plan') return 'orchestrating a team'
  return 'working'
}

/**
 * Bounded, per-session activity fold.
 */
export class ActivityFeed {
  /**
   * @param {{ maxCommands?: number, maxTouches?: number, maxRunning?: number }} [options]
   */
  constructor(options = {}) {
    this.maxCommands = options.maxCommands ?? 60
    this.maxTouches = options.maxTouches ?? 120
    this.maxRunning = options.maxRunning ?? 40
    /** @type {Map<string, { running: Map<string, object>, commands: object[], touches: Map<string, object>, lastAt: number }>} */
    this.sessions = new Map()
  }

  /** The per-session state, created on demand. */
  #state(sessionId) {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = { running: new Map(), commands: [], touches: new Map(), lastAt: 0 }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  /**
   * Record the start of a tool call.
   * @param {string} sessionId
   * @param {{ callId: string, name: string, args?: any, at?: number }} input
   */
  begin(sessionId, input) {
    const state = this.#state(sessionId)
    const at = input.at ?? Date.now()
    state.lastAt = at
    const verb = activityVerbOf(input.name, input.args)
    const entry = {
      callId: input.callId,
      name: input.name,
      verb,
      target: targetPathOf(input.name, input.args) ?? null,
      command: typeof input.args?.command === 'string' ? input.args.command : null,
      kind: SHELL_TOOLS.has(input.name) ? classifyCommand(input.args?.command) : classifyToolKind(input.name),
      startedAt: at,
    }
    state.running.set(input.callId, entry)
    while (state.running.size > this.maxRunning) {
      const oldest = state.running.keys().next()
      if (oldest.done === true) break
      state.running.delete(oldest.value)
    }
    if (entry.target !== null && (WRITE_TOOLS.has(input.name) || READ_TOOLS.has(input.name))) {
      this.touch(sessionId, entry.target, WRITE_TOOLS.has(input.name) ? 'write' : 'read', at)
    }
    return entry
  }

  /**
   * Record the end of a tool call and, when it ran something, a command row.
   * @param {string} sessionId
   * @param {{ callId: string, name: string, isError: boolean, content?: string, meta?: any, at?: number }} input
   */
  end(sessionId, input) {
    const state = this.#state(sessionId)
    const at = input.at ?? Date.now()
    state.lastAt = at
    const started = state.running.get(input.callId)
    state.running.delete(input.callId)
    const startedAt = started?.startedAt ?? at
    const kind = started?.kind ?? classifyToolKind(input.name)
    const verb = started?.verb ?? activityVerbOf(input.name, undefined)
    const command = started?.command ?? null
    const target = started?.target ?? null

    if (command !== null || kind === 'test' || kind === 'build' || kind === 'lint') {
      const text = String(input.content ?? '')
      const exitCode = extractExitCode(text, input.meta)
      state.commands.push({
        callId: input.callId,
        command: command ?? `${input.name} call`,
        kind,
        verb,
        target,
        status: input.isError === true ? 'failed' : 'passed',
        exitCode: exitCode ?? null,
        startedAt,
        endedAt: at,
        durationMs: Math.max(0, at - startedAt),
        // Bounded: a 5 MB command output must not cross the SSE wire.
        output: text.length > 20000 ? `${text.slice(0, 20000)}\n…[truncated at 20000 characters]` : text,
        truncated: text.length > 20000,
      })
      while (state.commands.length > this.maxCommands) state.commands.shift()
    }
    if (target !== null) this.touch(sessionId, target, WRITE_TOOLS.has(input.name) ? 'write' : 'read', at, input.isError)
    return { startedAt, endedAt: at }
  }

  /** Record one file interaction, keeping the latest state per path. */
  touch(sessionId, path, operation, at, isError) {
    const state = this.#state(sessionId)
    const existing = state.touches.get(path)
    state.touches.set(path, {
      path,
      operation: operation === 'write' ? 'write' : 'read',
      lastAt: at,
      count: (existing?.count ?? 0) + 1,
      error: isError === true,
    })
    while (state.touches.size > this.maxTouches) {
      const oldest = state.touches.keys().next()
      if (oldest.done === true) break
      state.touches.delete(oldest.value)
    }
  }

  /**
   * The panel's view of one session.
   * @param {string} sessionId
   */
  snapshot(sessionId) {
    const state = this.sessions.get(sessionId)
    if (state === undefined) {
      return { current: null, running: [], commands: [], files: [], idle: true }
    }
    const running = [...state.running.values()].sort((left, right) => left.startedAt - right.startedAt)
    const files = [...state.touches.values()].sort((left, right) => right.lastAt - left.lastAt)
    const current = running.length > 0 ? running[running.length - 1] : null
    return {
      current,
      running,
      idle: running.length === 0,
      commands: state.commands.slice(-40).reverse(),
      files,
      lastAt: state.lastAt,
    }
  }

  /** Drop one session's history. */
  forget(sessionId) {
    this.sessions.delete(sessionId)
  }
}

/** A coarse kind for a non-shell tool. */
function classifyToolKind(name) {
  if (WRITE_TOOLS.has(name)) return 'edit'
  if (name === 'read') return 'read'
  if (name === 'grep' || name === 'glob') return 'search'
  if (typeof name === 'string' && name.startsWith(BROWSER_PREFIX)) return 'browser'
  return 'tool'
}
