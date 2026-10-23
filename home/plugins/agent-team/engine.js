// Agent Team — the dispatcher.
//
// This is the only module that starts real work. Everything else in this
// package either decides (graph.js), describes (roles.js/context.js), observes
// (workspace.js) or remembers (store.js).
//
// ── The shape of a dispatch ────────────────────────────────────────────────
//   1. pick tasks that are `ready` AND whose writable scope does not overlap a
//      task already running (graph.eligibleTasks),
//   2. take a slot from the bounded queue,
//   3. snapshot the task's declared scope (so what it actually changes is
//      observable later),
//   4. build the bounded context pack,
//   5. call `ctx.subagents.start(provider, request)` — a REAL child agent in its
//      own session, with this role's persona, this role's tool restriction and
//      the structured result contract,
//   6. await the child's result, reconcile claimed vs observed changes, record
//      the outcome, release the slot, and notify the Boss.
//
// ── Why `dispatch()` returns immediately ──────────────────────────────────
// A blocking tool call that waits for four subagents would hold the Boss's step
// open for minutes and give the user no progress. Instead `dispatch()` fills the
// queue and returns, and each settled task delivers a notice into the Boss's own
// turn stream via `Agent.followup()` / `Agent.steer()`. That is the same
// delivery contract the harness's continuable-subagent settlement notice uses, so
// the Boss behaves identically whether a child was started by this engine or by
// the plain `subagent` tool: it is woken, it evaluates, it decides.
//
// ── Bounded, by construction ──────────────────────────────────────────────
// `maxConcurrent` slots, `maxAttempts` per task, `maxDispatches` per
// orchestration, and `maxDepth: 1` on every child (so a worker cannot delegate
// further through this engine). A provider that cannot run calls concurrently
// simply leaves slots unused; nothing here pretends to be parallel.

import {
  STATES,
  acceptTask,
  completionReadiness,
  eligibleTasks,
  ownershipConflicts,
  pushLog,
  recordResult,
  refreshReadiness,
  requireTask,
  selectKnowledge,
  setStatus,
} from './graph.js'
import { boundaryViolations, diffSnapshots, overlappingEdits, reconcileChanges } from './workspace.js'

/** Engine-side failure with a stable code. */
export class DispatchError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = 'DispatchError'
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

/**
 * Per-orchestration dispatcher. One instance serves every session: the queue and
 * the running-task map are keyed by session id, so two chats never contend for
 * one slot pool.
 */
export class TaskEngine {
  /**
   * @param {object} options
   * @param {object} options.store - OrchestrationStore
   * @param {object} options.runtime - host capabilities (see index.js)
   * @param {object} [options.logger]
   */
  constructor(options) {
    this.store = options.store
    this.runtime = options.runtime
    this.logger = options.logger ?? { info() {}, warn() {}, error() {} }
    /** @type {Map<string, Map<string, { controller: AbortController, promise: Promise<void> }>>} */
    this.running = new Map()
    /** @type {Set<string>} sessions whose orchestration has been stopped by the user */
    this.stopped = new Set()
  }

  /** Running tasks for one session, as `{ taskId, startedAt }`. */
  runningOf(sessionId) {
    const map = this.running.get(sessionId)
    if (map === undefined) return []
    return [...map.entries()].map(([taskId, entry]) => ({ taskId, startedAt: entry.startedAt }))
  }

  /** Whether one session's orchestration has been stopped. */
  isStopped(sessionId) {
    return this.stopped.has(sessionId)
  }

  /** Mark one session's orchestration stopped; new dispatches refuse. */
  stop(sessionId, reason) {
    this.stopped.add(sessionId)
    const orchestration = this.store.load(sessionId)
    if (orchestration !== null) {
      pushLog(orchestration, { kind: 'stopped', note: reason ?? 'stopped by the user' })
      this.store.save(orchestration, { immediate: true })
    }
  }

  /** Allow dispatch again after a stop (used when the user resumes). */
  resume(sessionId) {
    this.stopped.delete(sessionId)
  }

  /**
   * Fill the concurrency window with eligible tasks.
   *
   * Returns as soon as the window is full (or there is nothing eligible). Each
   * started task keeps running in the background and reports by notice.
   * @param {object} orchestration
   * @param {{ maxStart?: number }} [options]
   * @returns {Promise<{ started: object[], waiting: object[], notes: string[] }>}
   */
  async dispatch(orchestration, options = {}) {
    const sessionId = orchestration.sessionId
    const notes = []
    if (this.stopped.has(sessionId)) {
      throw new DispatchError(
        'stopped',
        'This orchestration was stopped. Resume it (team_resume) before dispatching more work.',
      )
    }
    const budget = orchestration.budget
    if (orchestration.usage.dispatches >= budget.maxDispatches) {
      throw new DispatchError(
        'budget-exhausted',
        `The dispatch budget is spent (${orchestration.usage.dispatches}/${budget.maxDispatches}). ` +
          'Raise maxDispatches deliberately, or finish with what has been produced.',
      )
    }

    const slots = Math.max(
      0,
      Math.min(
        budget.maxConcurrent - this.runningOf(sessionId).length,
        budget.maxDispatches - orchestration.usage.dispatches,
        options.maxStart ?? Number.POSITIVE_INFINITY,
      ),
    )

    refreshReadiness(orchestration)
    // The candidate list is computed once, when nothing in this batch has
    // started yet. Two tasks with overlapping scopes are both "ready" at that
    // moment, so each start must be re-checked against the tasks this same call
    // has already started — otherwise a plan whose overlap was reported is still
    // dispatched in parallel, which is the exact collision the graph exists to
    // prevent.
    const candidates = eligibleTasks(orchestration)
    const alreadyRunning = orchestration.tasks.filter((task) => task.status === STATES.running)
    const startedTasks = []
    const started = []
    const waiting = []

    for (const task of candidates) {
      if (started.length >= slots) {
        waiting.push({ taskId: task.id, title: task.title, reason: 'no free concurrency slot' })
        continue
      }
      if (task.attempt >= task.maxAttempts) {
        waiting.push({
          taskId: task.id,
          title: task.title,
          reason: `attempt budget exhausted (${task.attempt}/${task.maxAttempts})`,
        })
        continue
      }
      const clash = ownershipConflicts([task, ...alreadyRunning, ...startedTasks])
      if (clash.length > 0) {
        waiting.push({
          taskId: task.id,
          title: task.title,
          reason: `held back: its writable scope overlaps ${clash[0].tasks.filter((id) => id !== task.id).join(', ') || 'another task'} (${clash[0].paths.join(' vs ')})`,
        })
        pushLog(orchestration, {
          kind: 'ownership-deferred',
          taskId: task.id,
          note: `held back in this batch: overlaps ${clash[0].paths.join(' vs ')}`,
        })
        continue
      }
      try {
        const entry = this.#start(orchestration, task)
        started.push({ taskId: task.id, title: task.title, role: task.role, attempt: task.attempt })
        startedTasks.push(task)
        // Deliberately not awaited: the queue drives it.
        void entry.promise
      } catch (error) {
        notes.push(`task ${task.id} could not start: ${error?.message ?? String(error)}`)
        task.lastError = error?.message ?? String(error)
        recordFailure(orchestration, task)
      }
    }

    if (started.length === 0 && waiting.length === 0) {
      const pending = orchestration.tasks.filter(
        (task) => task.status === STATES.pending || task.status === STATES.blocked,
      )
      if (pending.length > 0) {
        notes.push(
          `${pending.length} task(s) are waiting on prerequisites that are not satisfied: ` +
            pending.map((task) => `${task.id}(${task.status})`).join(', '),
        )
      }
    }

    this.store.save(orchestration)
    this.runtime.emit({ type: 'dispatch', sessionId, started, waiting, notes })
    return { started, waiting, notes }
  }

  /**
   * Start one task. Registers it in the running map and returns the entry whose
   * `promise` settles when the task has been fully recorded.
   * @param {object} orchestration
   * @param {object} task
   */
  #start(orchestration, task) {
    const sessionId = orchestration.sessionId
    setStatus(task, STATES.running)
    task.assignedAt = Date.now()
    orchestration.usage.dispatches += 1
    const controller = new AbortController()
    const entry = {
      startedAt: Date.now(),
      controller,
      promise: undefined,
    }
    let map = this.running.get(sessionId)
    if (map === undefined) {
      map = new Map()
      this.running.set(sessionId, map)
    }
    map.set(task.id, entry)
    pushLog(orchestration, {
      kind: 'task-started',
      taskId: task.id,
      note: `attempt ${task.attempt}, role ${task.role}`,
    })
    this.runtime.emit({ type: 'task-started', sessionId, taskId: task.id, role: task.role, attempt: task.attempt })
    this.store.save(orchestration)

    entry.promise = this.#run(orchestration, task, controller.signal)
      .catch((error) => {
        this.logger.error('[agent-team] task %s crashed: %s', task.id, error?.stack ?? String(error))
        task.lastError = error?.message ?? String(error)
        try {
          recordFailure(orchestration, task)
        } catch {
          // The task may already be terminal; the crash is recorded either way.
        }
        this.store.save(orchestration)
      })
      .finally(() => {
        const live = this.running.get(sessionId)
        live?.delete(task.id)
        if (live !== undefined && live.size === 0) this.running.delete(sessionId)
        this.runtime.emit({
          type: 'task-settled',
          sessionId,
          taskId: task.id,
          status: task.status,
          elapsedMs: Date.now() - entry.startedAt,
        })
        this.#maybeNotifyIdle(orchestration)
      })
    return entry
  }

  /**
   * The full lifecycle of one task: snapshot → pack → start child → settle.
   * @param {object} orchestration
   * @param {object} task
   * @param {AbortSignal} signal
   */
  async #run(orchestration, task, signal) {
    const sessionId = orchestration.sessionId
    const role = this.runtime.roleFor(task.role)
    const startedAt = Date.now()

    let before
    try {
      before = await this.runtime.snapshotScope(orchestration, task, signal)
    } catch (error) {
      this.logger.warn('[agent-team] cannot snapshot scope for %s: %s', task.id, error?.message)
      before = new Map()
    }

    const decisions = this.runtime.decisionsFor(orchestration, task)
    const pack = await this.runtime.buildPack({ orchestration, task, role, decisions, signal })
    this.runtime.emit({
      type: 'task-context',
      sessionId,
      taskId: task.id,
      stats: pack.stats,
    })

    if (signal.aborted) {
      task.lastError = 'cancelled before the subagent started'
      setStatus(task, STATES.cancelled)
      return
    }

    let run
    try {
      run = await this.runtime.startSubagent({
        orchestration,
        task,
        role,
        prompt: pack.text,
        signal,
      })
    } catch (error) {
      task.lastError = `the subagent could not be started: ${error?.message ?? String(error)}`
      if (signal.aborted) {
        setStatus(task, STATES.cancelled)
      } else {
        recordFailure(orchestration, task)
        this.runtime.notifyLead(
          orchestration,
          `Task ${task.id} ("${task.title}", role ${task.role}) could not be started: ` +
            `${task.lastError}. Decide whether to retry, reassign or simplify it.`,
          { wake: true, taskId: task.id },
        )
      }
      this.store.save(orchestration)
      return
    }

    task.assignedSubagentId = run.id ?? null
    this.store.save(orchestration)

    let outcome
    try {
      outcome = await run.result
    } catch (error) {
      task.lastError = `the subagent run failed: ${error?.message ?? String(error)}`
      await safeDispose(run)
      recordFailure(orchestration, task)
      this.runtime.notifyLead(
        orchestration,
        `Task ${task.id} ("${task.title}") failed at the run level: ${task.lastError}`,
        { wake: true, taskId: task.id },
      )
      this.store.save(orchestration)
      return
    } finally {
      await safeDispose(run)
    }

    const elapsedMs = Date.now() - startedAt
    const structured = normaliseOutcome(outcome, role)

    // Reconcile what the child claimed against what actually changed inside its
    // declared scope. This is the half of conflict detection a child cannot lie
    // about.
    let observedChanges = []
    try {
      const after = await this.runtime.snapshotScope(orchestration, task, undefined)
      observedChanges = diffSnapshots(before, after)
    } catch (error) {
      this.logger.warn('[agent-team] cannot snapshot scope after %s: %s', task.id, error?.message)
    }
    const writable = [
      ...(task.ownership?.create ?? []),
      ...(task.ownership?.modify ?? []),
    ]
    const violations = boundaryViolations(observedChanges, writable)
    const reconciliation = reconcileChanges(structured.filesChanged, observedChanges)

    recordResult(
      orchestration,
      task.id,
      {
        ...structured,
        filesChanged: mergeChanges(structured.filesChanged, observedChanges),
        notes: appendNotes(structured.notes, violations, reconciliation),
      },
      { subagentId: run.id, agentMs: elapsedMs },
    )

    // A child that stepped outside its boundary never gets a free pass into
    // review: the Boss is told, with the exact paths.
    if (violations.length > 0) {
      orchestration.conflicts.push({
        kind: 'boundary',
        code: 'outside-declared-scope',
        tasks: [task.id],
        paths: violations.map((entry) => entry.path),
        detectedAt: Date.now(),
      })
      pushLog(orchestration, {
        kind: 'boundary-violation',
        taskId: task.id,
        note: violations.map((entry) => entry.path).join(', '),
      })
    }

    if (task.progress.noProgressStrikes >= orchestration.budget.noProgressLimit) {
      task.lastError =
        `no meaningful progress across ${task.progress.noProgressStrikes} attempt(s); ` +
        'the subagent produced no files, findings, tests or evidence'
      if (task.status === STATES.awaitingReview) {
        setStatus(task, task.attempt < task.maxAttempts ? STATES.ready : STATES.failed)
      }
    }

    this.store.save(orchestration, { immediate: true })
    this.runtime.emit({
      type: 'task-result',
      sessionId,
      taskId: task.id,
      status: task.status,
      resultStatus: structured.status,
      elapsedMs,
      subagentId: run.id,
      filesChanged: structured.filesChanged,
      violations,
      reconciliation,
    })

    this.runtime.notifyLead(
      orchestration,
      this.runtime.describeSettlement({ orchestration, task, structured, violations, reconciliation, observedChanges }),
      { wake: true, taskId: task.id },
    )
  }

  /**
   * When nothing is running any more, tell the Boss exactly what is left.
   *
   * Silence here is the difference between an orchestration that stalls and one
   * the Boss can always drive forward: an empty queue is the state in which the
   * Boss most needs a prompt.
   */
  #maybeNotifyIdle(orchestration) {
    const sessionId = orchestration.sessionId
    if (this.runningOf(sessionId).length > 0) return
    refreshReadiness(orchestration)
    const active = orchestration.tasks.filter(
      (task) =>
        task.status === STATES.running ||
        task.status === STATES.ready ||
        task.status === STATES.pending ||
        task.status === STATES.awaitingReview,
    )
    const readiness = completionReadiness(orchestration)
    const overlaps = collectOverlaps(orchestration)
    if (overlaps.length > 0) {
      orchestration.conflicts.push(
        ...overlaps.map((overlap) => ({
          kind: 'observed',
          code: 'overlapping-edits',
          tasks: overlap.tasks,
          paths: [overlap.path],
          detectedAt: Date.now(),
        })),
      )
      this.runtime.emit({ type: 'conflicts', sessionId, conflicts: overlaps })
    }
    this.runtime.emit({
      type: 'idle',
      sessionId,
      activeTasks: active.map((task) => ({ id: task.id, status: task.status, title: task.title })),
      complete: readiness.complete,
      blockers: readiness.reasons,
      overlaps,
    })
    this.store.save(orchestration)
    this.runtime.notifyLead(
      orchestration,
      this.runtime.describeIdle({ orchestration, active, readiness, overlaps }),
      { wake: active.length > 0 || overlaps.length > 0, taskId: null },
    )
  }

  /**
   * Cancel one task. A running task is aborted; its child disposes on the way
   * out, so cancellation does not leak a live agent.
   * @param {object} orchestration
   * @param {string} taskId
   * @param {string} reason
   */
  async cancel(orchestration, taskId, reason) {
    const task = requireTask(orchestration, taskId)
    const map = this.running.get(orchestration.sessionId)
    const entry = map?.get(taskId)
    if (entry !== undefined) {
      entry.controller.abort(new Error(reason ?? 'cancelled'))
    }
    if (task.status === STATES.running) {
      setStatus(task, STATES.cancelled)
    } else if (task.status !== STATES.cancelled) {
      setStatus(task, STATES.cancelled)
    }
    task.cancelledReason = String(reason ?? 'cancelled by the orchestrator')
    pushLog(orchestration, { kind: 'task-cancelled', taskId, note: task.cancelledReason })
    refreshReadiness(orchestration)
    this.store.save(orchestration, { immediate: true })
    this.runtime.emit({ type: 'task-cancelled', sessionId: orchestration.sessionId, taskId, reason })
    return task
  }

  /** Cancel every running task of one session and stop new dispatches. */
  async cancelAll(orchestration, reason) {
    this.stop(orchestration.sessionId, reason)
    const running = this.runningOf(orchestration.sessionId)
    for (const entry of running) {
      await this.cancel(orchestration, entry.taskId, reason).catch(() => {})
    }
    orchestration.phase = 'cancelled'
    this.store.save(orchestration, { immediate: true })
    return running.map((entry) => entry.taskId)
  }

  /**
   * Ask the Boss to review a settled task. Accepting requires evidence; this is
   * the method the review tool calls, so the rule lives in one place.
   */
  accept(orchestration, taskId, evaluation) {
    return acceptTask(orchestration, taskId, evaluation)
  }

  /**
   * Wait until no task is running for a session.
   *
   * Bounded on purpose: an unbounded wait inside a `wait: true` tool call would
   * hold the Boss's step open forever if a worker wedged. On timeout this throws
   * so the caller can report an honest "still running" rather than appearing to
   * have hung.
   * @param {string} sessionId
   * @param {number} [timeoutMs]
   */
  async idle(sessionId, timeoutMs = 0) {
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY
    for (;;) {
      const running = this.runningOf(sessionId)
      if (running.length === 0) return
      if (Date.now() > deadline) {
        throw new DispatchError(
          'wait-timeout',
          `waited ${timeoutMs}ms and ${running.length} worker(s) are still running: ` +
            running.map((entry) => entry.taskId).join(', '),
        )
      }
      const map = this.running.get(sessionId)
      const pending = running.map((entry) => map?.get(entry.taskId)?.promise).filter(Boolean)
      if (pending.length === 0) return
      await Promise.race([
        Promise.all(pending),
        new Promise((resolve) => setTimeout(resolve, 25)),
      ])
    }
  }

  /** Abort everything and flush state (plugin disposal). */
  async dispose(reason) {
    for (const [sessionId, map] of this.running) {
      for (const entry of map.values()) {
        entry.controller.abort(new Error(reason ?? 'the plugin was disposed'))
      }
      map.clear()
      this.running.delete(sessionId)
    }
    this.store.flushAll()
  }
}

/** Dispose a run without letting a disposal failure mask the real outcome. */
async function safeDispose(run) {
  try {
    await run.dispose()
  } catch {
    // A disposal failure after a settled result changes nothing observable.
  }
}

/**
 * Convert whatever the child returned into the canonical result shape.
 *
 * A provider that honours `outputSchema` hands us `structured`. When it does not
 * (or the child failed to satisfy the schema), the plain output text is still
 * kept — as a `partial` result with an explicit note, never as a silent success.
 * @param {{ structured?: unknown, output?: unknown[], stopReason?: string, diagnostic?: string }} outcome
 * @param {object} role
 */
export function normaliseOutcome(outcome, role) {
  const stopReason = String(outcome?.stopReason ?? 'unknown')
  const structured = outcome?.structured
  if (structured !== undefined && structured !== null && typeof structured === 'object') {
    return { .../** @type {object} */ (structured), role: role?.id }
  }
  const text = extractText(outcome?.output)
  const failed = stopReason !== 'completed'
  return {
    status: failed ? 'failed' : 'partial',
    summary:
      text.length > 0
        ? text.slice(0, 4_000)
        : `The ${role?.id ?? 'subagent'} returned no structured result${outcome?.diagnostic ? `: ${outcome.diagnostic}` : ''}.`,
    filesChanged: [],
    findings: [],
    testsRun: [],
    verificationEvidence: [],
    errors: [
      `stop reason: ${stopReason}`,
      ...(typeof outcome?.diagnostic === 'string' ? [outcome.diagnostic] : []),
      'the child did not return a valid structured result, so its claims cannot be verified',
    ],
    blockers: [],
    decisionsNeeded: [],
    assumptions: [],
    question: null,
    notes: '',
    role: role?.id,
  }
}

/** Extract plain text from an array of model-facing content blocks. */
function extractText(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/** Merge the child's claimed changes with the observed ones, without duplicates. */
function mergeChanges(reported, observed) {
  const seen = new Map()
  for (const entry of observed ?? []) seen.set(entry.path, entry)
  for (const entry of reported ?? []) {
    if (!seen.has(entry.path)) seen.set(entry.path, entry)
  }
  return [...seen.values()].sort((left, right) => left.path.localeCompare(right.path))
}

/** Append reconciliation facts to the child's notes so the Boss sees them. */
function appendNotes(notes, violations, reconciliation) {
  const lines = []
  if (typeof notes === 'string' && notes.length > 0) lines.push(notes)
  if (violations.length > 0) {
    lines.push(
      `BOUNDARY VIOLATION: changed paths outside the declared scope: ${violations
        .map((entry) => `${entry.action} ${entry.path}`)
        .join(', ')}`,
    )
  }
  if (reconciliation.unreported.length > 0) {
    lines.push(
      `UNREPORTED CHANGES: the working tree changed but the result did not list: ${reconciliation.unreported
        .map((entry) => entry.path)
        .join(', ')}`,
    )
  }
  if (reconciliation.phantom.length > 0) {
    lines.push(
      `UNCONFIRMED CLAIMS: the result lists files that did not change: ${reconciliation.phantom
        .map((entry) => entry.path)
        .join(', ')}`,
    )
  }
  return lines.join('\n')
}

/** Mark a task failed (or ready for another attempt) after a dispatch failure. */
function recordFailure(orchestration, task) {
  if (task.status === STATES.running) {
    if (task.attempt < task.maxAttempts) {
      // Transition through a legal path: running -> failed -> ready.
      setStatus(task, STATES.failed)
      setStatus(task, STATES.pending)
      refreshReadiness(orchestration)
      if (task.status === STATES.pending) {
        // Prerequisites are still satisfied, so pending immediately becomes ready.
        refreshReadiness(orchestration)
      }
    } else {
      setStatus(task, STATES.failed)
    }
  }
  pushLog(orchestration, { kind: 'task-failed', taskId: task.id, note: task.lastError ?? 'unknown failure' })
}

/** Observed overlapping edits across every settled task of one orchestration. */
export function collectOverlaps(orchestration) {
  const taskChanges = orchestration.tasks
    .filter((task) => task.result !== null && task.result !== undefined)
    .map((task) => ({ taskId: task.id, files: task.result.filesChanged ?? [] }))
  return overlappingEdits(taskChanges)
}

/** Whether a plan's declared scopes conflict (surfaced by the planning tool). */
export function planConflicts(orchestration) {
  return ownershipConflicts(orchestration.tasks)
}

/** Re-export for the tools module's convenience. */
export { selectKnowledge, STATES }
