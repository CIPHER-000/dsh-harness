// Agent Team — durable per-session orchestration state.
//
// ── What has to survive a restart, and why ─────────────────────────────────
// The Boss Agent's conversation is already durable: it is the session log, and
// `sessionPersistence` replays it. What is NOT recoverable from that log is the
// task graph, which tasks were mid-flight, which subagents had been published,
// which acceptance criteria carry evidence, and what the budget had already
// spent. Reconstructing that from prose is exactly the failure mode this file
// exists to prevent, so it is written as one JSON document per Boss session.
//
// ── Where it lives ────────────────────────────────────────────────────────
// `~/.dsh/storages/agent-team/<session>.json`. The harness already keeps
// `storages/` for exactly this kind of derived-but-durable state
// (`dsh-storage-json` mounts its root there), so we join that convention rather
// than inventing a second data directory.
//
// ── Crash safety ──────────────────────────────────────────────────────────
// Every save writes a sibling `.tmp` file and renames it over the target, so a
// crash mid-write leaves the previous good document rather than a truncated
// one. Saves are debounced because the engine mutates state on every observed
// tool call and file write — an fsync per mutation would dominate the run.
//
// ── Recovery on resume ────────────────────────────────────────────────────
// A document loaded after a restart cannot contain a genuinely `running` task:
// the process that owned that subagent is gone. `recover()` therefore converts
// `running` to `ready` (re-dispatchable) and records a strike plus a log entry,
// rather than silently pretending the task is still in flight. `awaiting-review`
// and `awaiting-user` survive unchanged because their state is meaningful
// without a live process.

import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PHASES, STATES, completionReadiness, pushLog, refreshReadiness } from './graph.js'

/** A filename-safe encoding of a session id (ids contain `-` and alphanumerics). */
export function sessionFileKey(sessionId) {
  const raw = String(sessionId)
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '_')
  // Guard against a pathological id producing an unusable filename.
  if (safe.length <= 120 && safe === raw) return safe
  return safe.slice(0, 96)
}

/**
 * The durable store. One instance per plugin mount; it owns a small in-memory
 * cache so tool calls do not re-read the disk on every step.
 */
export class OrchestrationStore {
  /**
   * @param {{ root: string, debounceMs?: number, logger?: { warn: Function, info: Function } }} options
   */
  constructor(options) {
    this.root = options.root
    this.debounceMs = options.debounceMs ?? 250
    this.logger = options.logger ?? { warn() {}, info() {} }
    /** @type {Map<string, { state: object, timer: any, dirty: boolean, path: string }>} */
    this.cache = new Map()
    this.ensureRoot()
  }

  /** Create the storage directory once, tolerating a concurrent creation. */
  ensureRoot() {
    try {
      mkdirSync(this.root, { recursive: true })
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }

  /** Absolute path of one session's document. */
  pathFor(sessionId) {
    return join(this.root, `${sessionFileKey(sessionId)}.json`)
  }

  /**
   * Load one session's orchestration, recovering interrupted work.
   * @param {string} sessionId
   * @returns {object | null}
   */
  load(sessionId) {
    const entry = this.cache.get(sessionId)
    if (entry !== undefined) return entry.state
    const path = this.pathFor(sessionId)
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      this.logger.warn('[agent-team] cannot read %s: %s', path, error?.message ?? String(error))
      return null
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      // A corrupt document must not brick the session. Keep it for inspection
      // and start clean rather than throwing on every tool call.
      this.logger.warn('[agent-team] corrupt state at %s (%s); parking it and starting fresh', path, error?.message ?? String(error))
      try {
        renameSync(path, `${path}.corrupt-${Date.now()}`)
      } catch {
        // Best effort only.
      }
      return null
    }
    if (parsed?.version !== 1) {
      this.logger.warn('[agent-team] unsupported state version %s at %s; ignoring', parsed?.version, path)
      return null
    }
    recover(parsed)
    this.cache.set(sessionId, { state: parsed, timer: null, dirty: false, path })
    return parsed
  }

  /**
   * Store one session's state and schedule a debounced flush.
   * @param {object} state
   * @param {{ immediate?: boolean }} [options]
   */
  save(state, options = {}) {
    const sessionId = state.sessionId
    let entry = this.cache.get(sessionId)
    if (entry === undefined) {
      entry = { state, timer: null, dirty: false, path: this.pathFor(sessionId) }
      this.cache.set(sessionId, entry)
    } else {
      entry.state = state
    }
    entry.dirty = true
    if (options.immediate === true) {
      this.flush(sessionId)
      return
    }
    if (entry.timer !== null) return
    entry.timer = setTimeout(() => {
      entry.timer = null
      this.flush(sessionId)
    }, this.debounceMs)
    // The timer must never hold the process open.
    if (typeof entry.timer?.unref === 'function') entry.timer.unref()
  }

  /**
   * Write one session's state to disk now.
   * @param {string} sessionId
   * @returns {boolean} whether a write happened
   */
  flush(sessionId) {
    const entry = this.cache.get(sessionId)
    if (entry === undefined || entry.dirty !== true) return false
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    const path = entry.path
    const temp = `${path}.tmp`
    try {
      this.ensureRoot()
      writeFileSync(temp, JSON.stringify(entry.state, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, path)
      entry.dirty = false
      return true
    } catch (error) {
      this.logger.warn('[agent-team] cannot persist %s: %s', path, error?.message ?? String(error))
      try {
        if (statSync(temp).isFile()) unlinkSync(temp)
      } catch {
        // Best effort only.
      }
      return false
    }
  }

  /** Flush every dirty session (used on plugin disposal). */
  flushAll() {
    for (const sessionId of this.cache.keys()) this.flush(sessionId)
  }

  /** Forget one session's cached state without deleting the durable document. */
  evict(sessionId) {
    const entry = this.cache.get(sessionId)
    if (entry?.timer != null) clearTimeout(entry.timer)
    this.cache.delete(sessionId)
  }

  /** Delete one session's durable document and forget it. */
  remove(sessionId) {
    this.evict(sessionId)
    const path = this.pathFor(sessionId)
    try {
      unlinkSync(path)
      return true
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      this.logger.warn('[agent-team] cannot delete %s: %s', path, error?.message ?? String(error))
      return false
    }
  }

  /** Session ids that have a durable document, newest first. */
  list() {
    try {
      return readdirSync(this.root)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          const path = join(this.root, name)
          let mtime = 0
          try {
            mtime = statSync(path).mtimeMs
          } catch {
            // Ignore a file that vanished between listing and stat.
          }
          return { sessionKey: name.slice(0, -'.json'.length), path, mtime }
        })
        .sort((left, right) => right.mtime - left.mtime)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
  }
}

/**
 * Reconcile a freshly loaded document with the fact that no process is running
 * it any more.
 *
 * `running` becomes `ready` with a recorded strike, because the subagent that
 * owned it is gone and the task must be re-dispatchable. The acceptance evidence
 * already gathered is untouched: a restart must never silently lose the proof
 * that something was verified.
 * @param {object} state
 * @returns {object} the same state, mutated
 */
export function recover(state) {
  let recovered = 0
  for (const task of state.tasks ?? []) {
    if (task.status === STATES.running) {
      task.status = STATES.ready
      task.assignedSubagentId = null
      task.startedAt = null
      task.progress = task.progress ?? { noProgressStrikes: 0, lastEvidenceAt: null }
      task.progress.noProgressStrikes = (task.progress.noProgressStrikes ?? 0) + 1
      recovered += 1
    }
  }
  if (recovered > 0) {
    pushLog(state, {
      kind: 'recovered',
      note: `${recovered} in-flight task(s) were interrupted by a restart and are ready to re-dispatch`,
    })
  }
  // A phase that implies live work cannot be trusted after a restart.
  if (state.phase === PHASES.running || state.phase === PHASES.integrating || state.phase === PHASES.verifying) {
    state.phase = (state.tasks ?? []).some(
      (task) => task.status === STATES.running || task.status === STATES.ready || task.status === STATES.pending,
    )
      ? PHASES.running
      : PHASES.planning
  }
  // An orchestration whose work is finished and whose criteria all carry evidence
  // is COMPLETED, not "planning". Showing the latter made a fully verified run
  // look like it had never started.
  if (state.phase === PHASES.planning || state.phase === PHASES.running) {
    if (completionReadiness(state).complete) state.phase = PHASES.completed
  }
  refreshReadiness(state)
  state.updatedAt = Date.now()
  return state
}
