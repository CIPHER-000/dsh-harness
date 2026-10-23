// Agent Team — the pure task-graph model.
//
// Nothing in this module performs I/O, reads a clock, or touches a Cordis
// service: it is the canonical, testable definition of what an orchestration
// IS. `store.js` persists the objects this module produces, and `engine.js`
// drives them. Keeping the state machine pure is what makes the twelve
// acceptance scenarios testable without model calls.
//
// ── Why a dependency graph and not a to-do list ─────────────────────────────
// A to-do list cannot express "the review task must not start until both
// implementation tasks finished", which is the only thing that makes parallel
// delegation safe. The graph is the unit of scheduling: `ready` is derived, not
// assigned, so a task can never be dispatched before its prerequisites are
// satisfied.
//
// ── States ─────────────────────────────────────────────────────────────────
//   pending           declared, but a prerequisite is not yet satisfied
//   ready             every prerequisite completed; eligible for dispatch
//   running           a real subagent is executing it right now
//   awaiting-review   the child reported completion; the Boss has NOT accepted
//   completed         the Boss accepted it against its acceptance criteria
//   blocked           a prerequisite failed or was cancelled
//   failed            the attempt(s) failed
//   cancelled         the Boss or the user stopped it
//
// The `awaiting-review` state exists because of one rule this system enforces
// everywhere: a subagent declaring its own task complete is not evidence.
// Only the Boss moves a task from `awaiting-review` to `completed`, and it may
// only do so with recorded evidence.

/** Canonical task states, in lifecycle order. */
export const STATES = Object.freeze({
  pending: 'pending',
  ready: 'ready',
  running: 'running',
  awaitingReview: 'awaiting-review',
  completed: 'completed',
  blocked: 'blocked',
  failed: 'failed',
  cancelled: 'cancelled',
})

/** States from which no further transition is expected without Boss action. */
export const TERMINAL_STATES = Object.freeze(['completed', 'failed', 'cancelled'])

/** Orchestration-level phases. */
export const PHASES = Object.freeze({
  planning: 'planning',
  running: 'running',
  awaitingUser: 'awaiting-user',
  integrating: 'integrating',
  verifying: 'verifying',
  completed: 'completed',
  blocked: 'blocked',
  cancelled: 'cancelled',
})

/** Legal task transitions. Anything else throws — silently ignoring a bad
 * transition is how an orchestrator ends up lying about progress. */
const TRANSITIONS = Object.freeze({
  pending: ['ready', 'blocked', 'cancelled'],
  ready: ['running', 'blocked', 'cancelled'],
  running: ['awaiting-review', 'failed', 'cancelled', 'ready'],
  'awaiting-review': ['completed', 'running', 'failed', 'cancelled'],
  completed: [],
  blocked: ['ready', 'cancelled', 'pending'],
  failed: ['running', 'pending', 'cancelled'],
  cancelled: ['pending'],
})

/** Default budget: a small focused team, deliberately. */
export const DEFAULT_BUDGET = Object.freeze({
  /** Maximum subagents executing at the same moment. */
  maxConcurrent: 3,
  /** Maximum tasks the graph may hold, so a plan cannot explode. */
  maxTasks: 24,
  /** Maximum dispatch attempts for one task (first try + retries). */
  maxAttempts: 2,
  /** Maximum total dispatches for the whole orchestration. */
  maxDispatches: 48,
  /** Advisory token ceiling summed over child usage; 0 disables the check. */
  tokenBudget: 0,
  /** A task with this many consecutive no-evidence results is escalated. */
  noProgressLimit: 2,
})

/** Error with a stable machine code, so tools can report precisely. */
export class GraphError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = 'GraphError'
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

let counter = 0
/** Deterministic-enough unique id for a task or criteria row. */
function nextId(prefix) {
  counter += 1
  return `${prefix}-${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * Compile one path glob to a regular expression. Supports `**` (any depth), `*`
 * (within one segment) and `?`. Backslashes are normalised to `/` first so a
 * Windows path and a POSIX path describe the same ownership boundary.
 *
 * `**` is handled as a whole segment: a trailing `**` matches every file below
 * the prefix, and a `**` sitting between two segments also matches the
 * zero-directory case (so it matches both the direct child and any nested one).
 * Getting this wrong in the permissive direction would let a worker write outside
 * its declared scope, so the two forms are translated separately rather than as a
 * blanket `.*`.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  const normalised = String(glob).replaceAll('\\', '/').replace(/^\.\//, '')
  let out = '^'
  for (let i = 0; i < normalised.length; i += 1) {
    const char = normalised[i]
    if (char === '*') {
      if (normalised[i + 1] === '*') {
        i += 1
        if (normalised[i + 1] === '/') {
          // A doubled star followed by a slash: zero or more complete segments.
          i += 1
          out += '(?:[^/]*/)*'
        } else {
          // A trailing (or embedded) `**` spans every remaining segment.
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (char === '?') {
      out += '[^/]'
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  out += '$'
  return new RegExp(out)
}

/** Normalise a path the way glob matching and ownership comparison expect. */
export function normalisePath(value) {
  return String(value ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
}

/**
 * Whether two ownership globs can match at least one common path.
 *
 * Exact overlap detection between two arbitrary globs is not decidable
 * cheaply, so this answers conservatively: it reports a conflict when either
 * pattern matches the other's literal prefix, when one is a prefix of the
 * other, or when the two share a literal directory prefix. A false positive
 * asks the Boss to look; a false negative would let two children overwrite
 * each other, so the bias is deliberate.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function globsOverlap(a, b) {
  const left = normalisePath(a)
  const right = normalisePath(b)
  if (left === right) return true
  if (left === '' || right === '') return false

  const leftStatic = staticPrefix(left)
  const rightStatic = staticPrefix(right)
  // A non-glob path is simply a path: test it against the other pattern.
  if (leftStatic === left && rightStatic === right) {
    return left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
  }
  if (leftStatic === left) {
    try {
      return globToRegExp(right).test(left)
    } catch {
      return true
    }
  }
  if (rightStatic === right) {
    try {
      return globToRegExp(left).test(right)
    } catch {
      return true
    }
  }
  // Both contain wildcards: compare their literal directory prefixes.
  const leftDir = leftStatic.slice(0, leftStatic.lastIndexOf('/') + 1)
  const rightDir = rightStatic.slice(0, rightStatic.lastIndexOf('/') + 1)
  if (leftDir === '' || rightDir === '') return true
  return leftDir.startsWith(rightDir) || rightDir.startsWith(leftDir)
}

/** The literal prefix of a glob, up to the first wildcard character. */
function staticPrefix(glob) {
  const index = glob.search(/[*?]/)
  return index < 0 ? glob : glob.slice(0, index)
}

/** Whether `path` is matched by any glob in `globs`. */
export function matchesAny(path, globs) {
  const target = normalisePath(path)
  for (const glob of globs ?? []) {
    if (globToRegExp(glob).test(target)) return true
  }
  return false
}

/** Normalise a declared ownership block, dropping empty lists. */
function normaliseOwnership(ownership) {
  const out = {}
  for (const key of ['create', 'modify', 'readOnly', 'mustNotTouch']) {
    const list = ownership?.[key]
    if (!Array.isArray(list) || list.length === 0) continue
    out[key] = list.map(normalisePath).filter(Boolean)
  }
  return out
}

/** Paths a task may write. */
export function writableGlobs(task) {
  return [...(task.ownership?.create ?? []), ...(task.ownership?.modify ?? [])]
}

/**
 * Ownership conflicts among a set of tasks that could touch the working tree at
 * the same time. Two shapes are reported:
 *
 *   `shared-write`     two tasks both declare a writable path that overlaps.
 *   `touched-through`  one task writes a path another declared `mustNotTouch`.
 *
 * `readOnly` matches are not conflicts: every worker may read everything.
 * @param {readonly object[]} tasks
 * @returns {{ code: string, tasks: [string, string], paths: [string, string] }[]}
 */
export function ownershipConflicts(tasks) {
  const conflicts = []
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const left = tasks[i]
      const right = tasks[j]
      for (const a of writableGlobs(left)) {
        for (const b of writableGlobs(right)) {
          if (globsOverlap(a, b)) {
            conflicts.push({ code: 'shared-write', tasks: [left.id, right.id], paths: [a, b] })
          }
        }
      }
      for (const a of writableGlobs(left)) {
        for (const b of right.ownership?.mustNotTouch ?? []) {
          if (globsOverlap(a, b)) {
            conflicts.push({ code: 'touched-through', tasks: [left.id, right.id], paths: [a, b] })
          }
        }
      }
      for (const a of writableGlobs(right)) {
        for (const b of left.ownership?.mustNotTouch ?? []) {
          if (globsOverlap(a, b)) {
            conflicts.push({ code: 'touched-through', tasks: [right.id, left.id], paths: [a, b] })
          }
        }
      }
    }
  }
  return conflicts
}

/**
 * Normalise one task declaration into the canonical shape.
 * @param {object} input
 * @returns {object}
 */
function normaliseTask(input) {
  const id = typeof input?.id === 'string' && input.id.length > 0 ? input.id : nextId('task')
  const dependsOn = Array.isArray(input?.dependsOn)
    ? [...new Set(input.dependsOn.map(String))]
    : []
  return {
    id,
    parentId: input?.parentId ?? null,
    title: String(input?.title ?? id),
    objective: String(input?.objective ?? input?.title ?? ''),
    role: String(input?.role ?? 'implementation'),
    status: STATES.pending,
    dependsOn,
    acceptance: toStringList(input?.acceptance),
    contextRefs: {
      files: toStringList(input?.contextRefs?.files),
      knowledge: toStringList(input?.contextRefs?.knowledge),
      notes: typeof input?.contextRefs?.notes === 'string' ? input.contextRefs.notes : '',
    },
    ownership: normaliseOwnership(input?.ownership),
    verification: {
      commands: toStringList(input?.verification?.commands),
      tests: toStringList(input?.verification?.tests),
      browserChecks: toStringList(input?.verification?.browserChecks),
    },
    attempt: 0,
    maxAttempts:
      Number.isSafeInteger(input?.maxAttempts) && input.maxAttempts > 0
        ? input.maxAttempts
        : DEFAULT_BUDGET.maxAttempts,
    assignedSubagentId: null,
    assignedAt: null,
    settledAt: null,
    startedAt: null,
    result: null,
    lastError: null,
    progress: { noProgressStrikes: 0, lastEvidenceAt: null },
    /** Set when the child asks a question the user must answer. */
    pendingQuestion: null,
    /** Soft, advisory parallelism hint for the Boss. */
    parallelGroup: typeof input?.parallelGroup === 'string' ? input.parallelGroup : null,
  }
}

/** Coerce an unknown into a list of non-empty strings. */
function toStringList(value) {
  if (!Array.isArray(value)) return []
  return value.map((entry) => String(entry)).filter((entry) => entry.length > 0)
}

/**
 * Build an empty orchestration for one Boss session.
 * @param {{ sessionId: string, goal: string, acceptanceCriteria?: unknown[], budget?: object }} input
 * @returns {object}
 */
export function createOrchestration(input) {
  const now = Date.now()
  return {
    version: 1,
    sessionId: String(input.sessionId),
    goal: String(input.goal ?? ''),
    phase: PHASES.planning,
    createdAt: now,
    updatedAt: now,
    tasks: [],
    knowledge: [],
    conflicts: [],
    budget: { ...DEFAULT_BUDGET, ...(input.budget ?? {}) },
    usage: { dispatches: 0, tokens: 0, agentMs: 0 },
    acceptanceCriteria: normaliseCriteria(input.acceptanceCriteria),
    pendingQuestion: null,
    log: [],
  }
}

/** Normalise acceptance criteria rows. */
function normaliseCriteria(input) {
  if (!Array.isArray(input)) return []
  return input.map((entry) => {
    if (typeof entry === 'string') {
      return { id: nextId('criterion'), text: entry, status: 'unverified', evidence: null }
    }
    return {
      id: typeof entry?.id === 'string' ? entry.id : nextId('criterion'),
      text: String(entry?.text ?? ''),
      status: 'unverified',
      evidence: null,
    }
  })
}

/**
 * Validate and install a task plan, replacing any previous one.
 *
 * Rejects (with a `GraphError`) rather than repairing: a plan the Boss cannot
 * express correctly is a plan whose failures would be attributed to the wrong
 * agent later.
 * @param {object} orchestration
 * @param {unknown[]} taskInputs
 * @returns {{ tasks: object[], conflicts: object[] }}
 */
export function planTasks(orchestration, taskInputs) {
  if (!Array.isArray(taskInputs)) {
    throw new GraphError('invalid-plan', 'tasks must be an array')
  }
  if (taskInputs.length > orchestration.budget.maxTasks) {
    throw new GraphError(
      'budget-exceeded',
      `plan declares ${taskInputs.length} tasks; the limit is ${orchestration.budget.maxTasks}. ` +
        'Split the work into a smaller focused team, or raise maxTasks deliberately.',
    )
  }
  const tasks = taskInputs.map(normaliseTask)

  const ids = new Set()
  for (const task of tasks) {
    if (ids.has(task.id)) {
      throw new GraphError('duplicate-task', `duplicate task id "${task.id}"`)
    }
    ids.add(task.id)
  }
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) {
        throw new GraphError(
          'unknown-dependency',
          `task "${task.id}" depends on unknown task "${dependency}"`,
        )
      }
      if (dependency === task.id) {
        throw new GraphError('circular-dependency', `task "${task.id}" depends on itself`)
      }
    }
  }
  const cycle = findCycle(tasks)
  if (cycle !== null) {
    throw new GraphError('circular-dependency', `dependency cycle: ${cycle.join(' -> ')}`)
  }

  orchestration.tasks = tasks
  orchestration.conflicts = ownershipConflicts(tasks).map((conflict) => ({
    ...conflict,
    kind: 'planned',
    detectedAt: Date.now(),
  }))
  orchestration.phase = PHASES.running
  orchestration.updatedAt = Date.now()
  refreshReadiness(orchestration)
  return { tasks, conflicts: orchestration.conflicts }
}

/**
 * Find one dependency cycle, or `null` when the graph is acyclic.
 * @param {readonly object[]} tasks
 * @returns {string[] | null} the cycle path, including its repeated first node
 */
export function findCycle(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const WHITE = 0
  const GREY = 1
  const BLACK = 2
  const colour = new Map(tasks.map((task) => [task.id, WHITE]))
  const stack = []

  const visit = (id) => {
    colour.set(id, GREY)
    stack.push(id)
    const task = byId.get(id)
    for (const dependency of task?.dependsOn ?? []) {
      if (!byId.has(dependency)) continue
      const state = colour.get(dependency)
      if (state === GREY) {
        const start = stack.indexOf(dependency)
        return [...stack.slice(start), dependency]
      }
      if (state === WHITE) {
        const found = visit(dependency)
        if (found !== null) return found
      }
    }
    stack.pop()
    colour.set(id, BLACK)
    return null
  }

  for (const task of tasks) {
    if (colour.get(task.id) !== WHITE) continue
    const found = visit(task.id)
    if (found !== null) return found
  }
  return null
}

/**
 * Recompute derived states (`pending` <-> `ready` <-> `blocked`) for tasks that
 * are not already executing or settled.
 *
 * Only `pending`, `ready` and `blocked` are recomputed: a `running` task is
 * owned by the engine, and a terminal one is owned by the Boss's judgement.
 * @param {object} orchestration
 */
export function refreshReadiness(orchestration) {
  const byId = new Map(orchestration.tasks.map((task) => [task.id, task]))
  for (const task of orchestration.tasks) {
    if (task.status !== STATES.pending && task.status !== STATES.ready && task.status !== STATES.blocked) {
      continue
    }
    let blocked = false
    let unmet = false
    for (const dependency of task.dependsOn) {
      const parent = byId.get(dependency)
      if (parent === undefined) {
        blocked = true
        continue
      }
      if (parent.status === STATES.failed || parent.status === STATES.cancelled) {
        blocked = true
      } else if (parent.status !== STATES.completed) {
        unmet = true
      }
    }
    const next = blocked ? STATES.blocked : unmet ? STATES.pending : STATES.ready
    if (task.status !== next) {
      setStatus(task, next)
      pushLog(orchestration, {
        kind: 'task-transition',
        taskId: task.id,
        to: next,
        note: blocked ? 'a prerequisite failed or was cancelled' : unmet ? 'waiting for prerequisites' : 'prerequisites satisfied',
      })
    }
  }
  orchestration.updatedAt = Date.now()
}

/** Apply one task transition, enforcing the transition table. */
export function setStatus(task, status) {
  const allowed = TRANSITIONS[task.status] ?? []
  if (!allowed.includes(status)) {
    throw new GraphError(
      'illegal-transition',
      `task "${task.id}" cannot move ${task.status} -> ${status}`,
    )
  }
  task.status = status
  if (status === STATES.running) {
    task.startedAt = Date.now()
    task.attempt += 1
  }
  if (TERMINAL_STATES.includes(status) || status === STATES.awaitingReview) {
    task.settledAt = Date.now()
  }
}

/**
 * Tasks that are ready to dispatch, in plan order.
 *
 * Ownership is re-checked against tasks already running: even a correct plan
 * can produce a conflict when an earlier task's declared scope was wider than
 * the plan assumed.
 * @param {object} orchestration
 * @returns {object[]}
 */
export function eligibleTasks(orchestration) {
  const running = orchestration.tasks.filter((task) => task.status === STATES.running)
  const eligible = []
  for (const task of orchestration.tasks) {
    if (task.status !== STATES.ready) continue
    const clash = ownershipConflicts([task, ...running])
    if (clash.length > 0) {
      pushLog(orchestration, {
        kind: 'ownership-deferred',
        taskId: task.id,
        note: `held back: overlaps a running task's writable scope (${clash[0].paths.join(' vs ')})`,
      })
      continue
    }
    eligible.push(task)
  }
  return eligible
}

/**
 * Record a child's structured result and move the task to `awaiting-review`.
 *
 * A result whose `status` is not `completed` fails the task instead: the child
 * reporting failure must not park the orchestration waiting for a review that
 * will never be meaningful.
 * @param {object} orchestration
 * @param {string} taskId
 * @param {object} result
 * @param {{ subagentId?: string, tokens?: number, agentMs?: number }} [observed]
 * @returns {object} the updated task
 */
export function recordResult(orchestration, taskId, result, observed = {}) {
  const task = requireTask(orchestration, taskId)
  if (task.status !== STATES.running && task.status !== STATES.awaitingReview) {
    throw new GraphError(
      'not-running',
      `task "${taskId}" is ${task.status}; only a running task can record a result`,
    )
  }
  task.result = {
    status: String(result?.status ?? 'partial'),
    summary: String(result?.summary ?? ''),
    filesChanged: normaliseFilesChanged(result?.filesChanged),
    findings: normaliseFindings(result?.findings),
    testsRun: normaliseTests(result?.testsRun),
    verificationEvidence: toStringList(result?.verificationEvidence),
    errors: toStringList(result?.errors),
    blockers: toStringList(result?.blockers),
    decisionsNeeded: toStringList(result?.decisionsNeeded),
    assumptions: toStringList(result?.assumptions),
    question: normaliseQuestion(result?.question),
    notes: typeof result?.notes === 'string' ? result.notes : '',
  }
  task.settledAt = Date.now()
  if (observed.subagentId !== undefined) task.assignedSubagentId = observed.subagentId
  if (Number.isFinite(observed.tokens)) orchestration.usage.tokens += observed.tokens
  if (Number.isFinite(observed.agentMs)) orchestration.usage.agentMs += observed.agentMs

  // Progress detection: a result that carries no new evidence is a strike.
  const evidenceWeight =
    task.result.filesChanged.length +
    task.result.findings.length +
    task.result.testsRun.length +
    task.result.verificationEvidence.length
  if (evidenceWeight === 0) {
    task.progress.noProgressStrikes += 1
  } else {
    task.progress.noProgressStrikes = 0
    task.progress.lastEvidenceAt = Date.now()
  }

  if (task.result.status === 'completed') {
    setStatus(task, STATES.awaitingReview)
  } else if (task.result.status === 'needs-input') {
    // A question needs a human; park the orchestration without losing the graph.
    orchestration.pendingQuestion = {
      taskId: task.id,
      question: task.result.question?.text ?? task.result.summary,
      options: task.result.question?.options ?? [],
      askedAt: Date.now(),
    }
    orchestration.phase = PHASES.awaitingUser
    task.pendingQuestion = task.result.question
    setStatus(task, STATES.awaitingReview)
  } else {
    task.lastError = task.result.errors[0] ?? task.result.summary ?? task.result.status
    setStatus(task, task.attempt < task.maxAttempts ? STATES.ready : STATES.failed)
  }
  pushLog(orchestration, {
    kind: 'task-result',
    taskId: task.id,
    note: `${task.result.status} (${evidenceWeight} evidence item(s))`,
  })
  refreshReadiness(orchestration)
  return task
}

/** The Boss accepts a delegated task. Requires evidence — see the module note. */
export function acceptTask(orchestration, taskId, evaluation) {
  const task = requireTask(orchestration, taskId)
  if (task.status !== STATES.awaitingReview) {
    throw new GraphError(
      'not-awaiting-review',
      `task "${taskId}" is ${task.status}; review acceptance applies to awaiting-review tasks`,
    )
  }
  const evidence = toStringList(evaluation?.evidence)
  const satisfied = evaluation?.satisfied !== false
  if (!satisfied) {
    task.lastError = String(evaluation?.reason ?? 'the Boss judged the result insufficient')
    setStatus(task, task.attempt < task.maxAttempts ? STATES.running : STATES.failed)
    task.attempt -= 1 // the caller's next dispatch owns the increment
    if (task.status === STATES.running) setStatus(task, STATES.ready)
    pushLog(orchestration, { kind: 'task-rejected', taskId: task.id, note: task.lastError })
    refreshReadiness(orchestration)
    return task
  }
  if (evidence.length === 0) {
    throw new GraphError(
      'evidence-required',
      `accepting task "${taskId}" requires at least one evidence item; ` +
        'a subagent saying it finished is not evidence',
    )
  }
  task.result.verificationEvidence = [...task.result.verificationEvidence, ...evidence]
  setStatus(task, STATES.completed)
  pushLog(orchestration, { kind: 'task-accepted', taskId: task.id, note: evidence.join('; ') })
  refreshReadiness(orchestration)
  return task
}

/** The Boss (or the user) cancels one task. */
export function cancelTask(orchestration, taskId, reason) {
  const task = requireTask(orchestration, taskId)
  if (TERMINAL_STATES.includes(task.status) && task.status !== STATES.failed) {
    throw new GraphError('terminal', `task "${taskId}" is already ${task.status}`)
  }
  if (task.status === STATES.running) {
    setStatus(task, STATES.cancelled)
  } else if (task.status === STATES.awaitingReview) {
    setStatus(task, STATES.cancelled)
  } else {
    setStatus(task, STATES.cancelled)
  }
  task.cancelledReason = String(reason ?? 'cancelled by the orchestrator')
  pushLog(orchestration, { kind: 'task-cancelled', taskId: task.id, note: task.cancelledReason })
  refreshReadiness(orchestration)
  return task
}

/** The Boss revises an existing task (used when re-planning after a failure). */
export function reviseTask(orchestration, taskId, patch) {
  const task = requireTask(orchestration, taskId)
  if (patch?.objective !== undefined) task.objective = String(patch.objective)
  if (patch?.title !== undefined) task.title = String(patch.title)
  if (patch?.contextRefs !== undefined) {
    task.contextRefs = {
      files: toStringList(patch.contextRefs.files),
      knowledge: toStringList(patch.contextRefs.knowledge),
      notes: typeof patch.contextRefs.notes === 'string' ? patch.contextRefs.notes : task.contextRefs.notes,
    }
  }
  if (patch?.ownership !== undefined) task.ownership = normaliseOwnership(patch.ownership)
  if (patch?.acceptance !== undefined) task.acceptance = toStringList(patch.acceptance)
  if (patch?.role !== undefined) task.role = String(patch.role)
  if (patch?.maxAttempts !== undefined && Number.isSafeInteger(patch.maxAttempts)) {
    task.maxAttempts = patch.maxAttempts
  }
  // A revised task gets a fresh budget of attempts, but never a silently
  // unlimited one.
  if (task.status === STATES.failed || task.status === STATES.blocked) {
    task.attempt = 0
    task.lastError = null
    setStatus(task, STATES.pending)
  }
  pushLog(orchestration, { kind: 'task-revised', taskId: task.id })
  refreshReadiness(orchestration)
  return task
}

/** Look up a task or fail with a precise code. */
export function requireTask(orchestration, taskId) {
  const task = orchestration.tasks.find((entry) => entry.id === taskId)
  if (task === undefined) {
    throw new GraphError('unknown-task', `no task "${taskId}" in this orchestration`)
  }
  return task
}

// ── result normalisation ────────────────────────────────────────────────────

function normaliseFilesChanged(input) {
  if (!Array.isArray(input)) return []
  return input
    .map((entry) => {
      if (typeof entry === 'string') return { path: normalisePath(entry), action: 'modified' }
      return {
        path: normalisePath(entry?.path),
        action: ['created', 'modified', 'deleted'].includes(entry?.action) ? entry.action : 'modified',
      }
    })
    .filter((entry) => entry.path.length > 0)
}

function normaliseFindings(input) {
  if (!Array.isArray(input)) return []
  return input
    .map((entry) => {
      if (typeof entry === 'string') return { claim: entry, evidence: '' }
      return {
        claim: String(entry?.claim ?? ''),
        evidence: String(entry?.evidence ?? ''),
        path: entry?.path === undefined ? undefined : normalisePath(entry.path),
        line: Number.isSafeInteger(entry?.line) ? entry.line : undefined,
      }
    })
    .filter((entry) => entry.claim.length > 0)
}

function normaliseTests(input) {
  if (!Array.isArray(input)) return []
  return input
    .map((entry) => {
      if (typeof entry === 'string') return { command: entry, outcome: 'unknown' }
      return {
        command: String(entry?.command ?? ''),
        outcome: ['passed', 'failed', 'unknown'].includes(entry?.outcome) ? entry.outcome : 'unknown',
        detail: typeof entry?.detail === 'string' ? entry.detail : '',
      }
    })
    .filter((entry) => entry.command.length > 0)
}

function normaliseQuestion(input) {
  if (input === undefined || input === null) return null
  const text = String(input?.text ?? input?.question ?? '')
  if (text.length === 0) return null
  return { text, options: toStringList(input?.options) }
}

/** Append one bounded log entry (a ring buffer: the log is for humans, not state). */
export function pushLog(orchestration, entry) {
  orchestration.log.push({ at: Date.now(), ...entry })
  const limit = 400
  if (orchestration.log.length > limit) {
    orchestration.log.splice(0, orchestration.log.length - limit)
  }
  orchestration.updatedAt = Date.now()
}

// ── acceptance criteria ─────────────────────────────────────────────────────

/**
 * Mark one acceptance criterion verified. Evidence is mandatory: this is the
 * single guard that stops the orchestration reporting success it cannot show.
 * @param {object} orchestration
 * @param {string} criterionId
 * @param {string} evidence
 * @returns {object}
 */
export function verifyCriterion(orchestration, criterionId, evidence) {
  const criterion = orchestration.acceptanceCriteria.find((entry) => entry.id === criterionId)
  if (criterion === undefined) {
    throw new GraphError('unknown-criterion', `no acceptance criterion "${criterionId}"`)
  }
  const text = String(evidence ?? '').trim()
  if (text.length === 0) {
    throw new GraphError(
      'evidence-required',
      `criterion "${criterionId}" needs evidence; record the command output, test result, or observation that proves it`,
    )
  }
  criterion.status = 'verified'
  criterion.evidence = text
  orchestration.updatedAt = Date.now()
  pushLog(orchestration, { kind: 'criterion-verified', note: `${criterionId}: ${text}` })
  return criterion
}

/** Mark one acceptance criterion failed, with the observed reason. */
export function failCriterion(orchestration, criterionId, evidence) {
  const criterion = orchestration.acceptanceCriteria.find((entry) => entry.id === criterionId)
  if (criterion === undefined) {
    throw new GraphError('unknown-criterion', `no acceptance criterion "${criterionId}"`)
  }
  criterion.status = 'failed'
  criterion.evidence = String(evidence ?? '')
  orchestration.updatedAt = Date.now()
  pushLog(orchestration, { kind: 'criterion-failed', note: `${criterionId}: ${evidence}` })
  return criterion
}

/** Criteria that are not verified yet. */
export function unverifiedCriteria(orchestration) {
  return orchestration.acceptanceCriteria.filter((entry) => entry.status !== 'verified')
}

/**
 * Whether the orchestration may be reported as complete. Every criterion must
 * be verified and every task must be completed or cancelled on purpose.
 * @param {object} orchestration
 * @returns {{ complete: boolean, reasons: string[] }}
 */
export function completionReadiness(orchestration) {
  const reasons = []
  const unverified = unverifiedCriteria(orchestration)
  for (const criterion of unverified) {
    reasons.push(
      `acceptance criterion ${criterion.status === 'failed' ? 'FAILED' : 'is unverified'}: ${criterion.text}`,
    )
  }
  for (const task of orchestration.tasks) {
    if (task.status === STATES.awaitingReview) reasons.push(`task "${task.id}" (${task.title}) is awaiting review`)
    if (task.status === STATES.running) reasons.push(`task "${task.id}" (${task.title}) is still running`)
    if (task.status === STATES.failed) reasons.push(`task "${task.id}" (${task.title}) failed`)
    if (task.status === STATES.blocked) reasons.push(`task "${task.id}" (${task.title}) is blocked`)
    if (task.status === STATES.ready || task.status === STATES.pending) {
      reasons.push(`task "${task.id}" (${task.title}) never ran`)
    }
  }
  const openConflicts = orchestration.conflicts.filter((entry) => entry.resolved !== true)
  for (const conflict of openConflicts) {
    reasons.push(
      `unresolved ${conflict.kind === 'observed' ? 'edit overlap' : 'ownership conflict'} between ` +
        `${conflict.tasks.join(' and ')} on ${conflict.paths.join(' vs ')}`,
    )
  }
  return { complete: reasons.length === 0, reasons }
}

// ── knowledge ───────────────────────────────────────────────────────────────

/**
 * Store one retrievable project-knowledge entry. This is the Boss's structured
 * long-term memory: it is what lets the Boss retain the authoritative
 * understanding of the project without keeping every file in its context.
 * @param {object} orchestration
 * @param {{ key: string, body: string, tags?: string[], paths?: string[] }} input
 */
export function putKnowledge(orchestration, input) {
  const key = String(input?.key ?? '').trim()
  if (key.length === 0) throw new GraphError('invalid-knowledge', 'a knowledge entry needs a key')
  const body = String(input?.body ?? '')
  const entry = {
    key,
    body,
    tags: toStringList(input?.tags),
    paths: toStringList(input?.paths).map(normalisePath),
    updatedAt: Date.now(),
  }
  const index = orchestration.knowledge.findIndex((candidate) => candidate.key === key)
  if (index >= 0) {
    orchestration.knowledge[index] = entry
  } else {
    orchestration.knowledge.push(entry)
  }
  orchestration.updatedAt = Date.now()
  return entry
}

/**
 * Retrieve knowledge entries relevant to a task: an explicit key reference
 * always wins; otherwise a bounded number of tag/path matches.
 * @param {object} orchestration
 * @param {{ knowledge?: string[], files?: string[], limit?: number }} query
 * @returns {object[]}
 */
export function selectKnowledge(orchestration, query) {
  const limit = Number.isSafeInteger(query?.limit) ? query.limit : 6
  const wanted = new Set(toStringList(query?.knowledge))
  const files = toStringList(query?.files).map(normalisePath)
  const chosen = []
  const seen = new Set()

  for (const entry of orchestration.knowledge) {
    if (!wanted.has(entry.key)) continue
    chosen.push(entry)
    seen.add(entry.key)
  }
  for (const entry of orchestration.knowledge) {
    if (chosen.length >= limit) break
    if (seen.has(entry.key)) continue
    const pathHit = files.some((file) =>
      entry.paths.some((owned) => globsOverlap(owned, file) || globToRegExp(owned).test(file)),
    )
    const tagHit = entry.tags.some((tag) => files.some((file) => file.includes(tag)))
    if (pathHit || tagHit) {
      chosen.push(entry)
      seen.add(entry.key)
    }
  }
  return chosen.slice(0, limit)
}

/** A compact, model-facing projection of the orchestration. */
export function summarise(orchestration) {
  const counts = {}
  for (const task of orchestration.tasks) {
    counts[task.status] = (counts[task.status] ?? 0) + 1
  }
  const readiness = completionReadiness(orchestration)
  return {
    sessionId: orchestration.sessionId,
    goal: orchestration.goal,
    phase: orchestration.phase,
    counts,
    taskCount: orchestration.tasks.length,
    criteria: orchestration.acceptanceCriteria.map((entry) => ({
      id: entry.id,
      text: entry.text,
      status: entry.status,
    })),
    conflicts: orchestration.conflicts.filter((entry) => entry.resolved !== true),
    pendingQuestion: orchestration.pendingQuestion,
    usage: orchestration.usage,
    budget: orchestration.budget,
    complete: readiness.complete,
    blockers: readiness.reasons,
  }
}
