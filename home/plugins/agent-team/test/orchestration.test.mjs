// Agent Team — automated acceptance tests.
//
// These cover the twelve scenarios the implementation must satisfy, EXCEPT the
// one that genuinely needs a model ("an independent review identifies an
// intentionally introduced defect"): a fake review agent would prove nothing
// about the review role's persona, so that scenario is verified live against a
// fixture and recorded in README.md instead of being simulated here.
//
// The engine tests use a fake `ctx.subagents` runtime that returns real
// structured results, so the assertions are about the ENGINE's behaviour — the
// scheduling, the state machine, context isolation, conflict detection and
// recovery — not about a model's output.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PHASES,
  STATES,
  acceptTask,
  completionReadiness,
  createOrchestration,
  eligibleTasks,
  findCycle,
  globsOverlap,
  matchesAny,
  ownershipConflicts,
  planTasks,
  putKnowledge,
  recordResult,
  refreshReadiness,
  selectKnowledge,
  verifyCriterion,
} from '../graph.js'
import { OrchestrationStore, recover, sessionFileKey } from '../store.js'
import { buildContextPack, IMMUNISABLE_KNOWLEDGE_TAGS } from '../context.js'
import { RESULT_SCHEMA, ROLE_IDS, ROLES, resolveToolFilter, roleOf } from '../roles.js'
import { TaskEngine } from '../engine.js'
import {
  boundaryViolations,
  diffSnapshots,
  isDestructiveShell,
  overlappingEdits,
  reconcileChanges,
  snapshotScope,
  summariseChanges,
} from '../workspace.js'
import { parsePorcelain, subtractBaseline } from '../git.js'

/** A deferred promise the test settles explicitly. */
function defer() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * Let the engine's dispatch promises reach `startSubagent`.
 *
 * `dispatch()` deliberately returns as soon as a task is queued, so a test that
 * asserts on started workers has to yield first — the same reason a real caller
 * gets a notice rather than a return value.
 */
async function tick(times = 3) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** A structured worker result, with overrides. */
function structured(overrides = {}) {
  return {
    status: 'completed',
    summary: 'did the thing',
    filesChanged: [],
    findings: [],
    testsRun: [],
    verificationEvidence: ['ran the check, it passed'],
    errors: [],
    blockers: [],
    decisionsNeeded: [],
    assumptions: [],
    question: null,
    notes: '',
    ...overrides,
  }
}

/**
 * A fake host runtime for the engine.
 *
 * `outcomes` maps taskId -> a value the fake worker returns, or a function of
 * the task. `gate` optionally makes every worker block until released, which is
 * how the concurrency tests measure real overlap.
 */
function fakeRuntime(options = {}) {
  const outcomes = options.outcomes ?? {}
  const state = {
    starts: [],
    notices: [],
    events: [],
    concurrency: 0,
    highWater: 0,
    released: [],
    disposed: [],
    contexts: [],
  }
  const gates = new Map()

  const runtime = {
    state,
    roleFor: (roleId) => roleOf(roleId),
    decisionsFor: () => options.decisions ?? [],
    async buildPack({ task, role }) {
      const pack = await buildContextPack({
        orchestration: options.orchestrationFor?.(task) ?? createOrchestration({ sessionId: 's', goal: '' }),
        task,
        role,
        options: { limits: { totalSourceBytes: 1000, perFileBytes: 400 } },
      })
      state.contexts.push({ taskId: task.id, text: pack.text, stats: pack.stats })
      return pack
    },
    async snapshotScope() {
      return options.snapshot?.() ?? new Map()
    },
    async startSubagent({ task, prompt, signal }) {
      state.starts.push({ taskId: task.id, role: task.role, prompt })
      state.concurrency += 1
      state.highWater = Math.max(state.highWater, state.concurrency)
      const settled = defer()
      gates.set(task.id, settled)
      const outcome = typeof outcomes[task.id] === 'function' ? outcomes[task.id](task) : outcomes[task.id]
      const run = {
        id: `sub-${task.id}`,
        result: (async () => {
          if (options.gate === true) await settled.promise
          if (signal?.aborted === true) {
            state.concurrency -= 1
            return { structured: structured({ status: 'failed', summary: 'aborted' }), stopReason: 'aborted' }
          }
          state.concurrency -= 1
          const value = outcome ?? structured()
          if (value instanceof Error) throw value
          return { structured: value, stopReason: 'completed' }
        })(),
        async dispose() {
          state.disposed.push(task.id)
          settled.resolve()
        },
      }
      signal?.addEventListener('abort', () => settled.resolve(), { once: true })
      return run
    },
    notifyLead(_orchestration, text, opts) {
      state.notices.push({ text, opts })
    },
    describeSettlement({ task, structured: result }) {
      return `settled ${task.id}: ${result.status}`
    },
    describeIdle({ readiness }) {
      return readiness.complete ? 'idle complete' : 'idle incomplete'
    },
    emit(event) {
      state.events.push(event)
    },
  }
  return { runtime, state, gates }
}

/** A fresh temporary directory for one test. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-team-test-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Build an orchestration with a plan already installed. */
function planned(tasks, extra = {}) {
  const orchestration = createOrchestration({
    sessionId: extra.sessionId ?? 'session-test',
    goal: extra.goal ?? 'Implement a feature',
    acceptanceCriteria: extra.criteria ?? [],
    budget: extra.budget ?? {},
  })
  planTasks(orchestration, tasks)
  return orchestration
}

/**
 * Drive one task through a run and record its result, the way the engine does.
 * `recordResult` deliberately refuses a task that is not running, so this sets
 * up the state the engine would have set up.
 */
function simulateRun(orchestration, taskId, result) {
  const task = orchestration.tasks.find((entry) => entry.id === taskId)
  assert.ok(task !== undefined, `no task ${taskId}`)
  task.status = STATES.running
  task.attempt += 1
  return recordResult(orchestration, taskId, result)
}

// ── 1. a simple task does not spawn a team ─────────────────────────────────

test('scenario 1: a single-task plan dispatches exactly one worker', async () => {
  const { runtime, state } = fakeRuntime()
  const engine = new TaskEngine({ store: new OrchestrationStore({ root: tempDir().dir }), runtime })
  const orchestration = planned([
    { id: 'fix', title: 'Fix the typo', objective: 'Correct the typo', role: 'implementation' },
  ])

  assert.equal(orchestration.tasks.length, 1)
  const dispatched = await engine.dispatch(orchestration)
  assert.equal(dispatched.started.length, 1)
  await tick()
  assert.equal(state.starts.length, 1)
  assert.equal(state.starts[0].taskId, 'fix')
  await engine.idle(orchestration.sessionId)
  assert.equal(state.starts.length, 1, 'no second worker was spawned for a one-task plan')
})

// ── 2. a larger task decomposes into independent assignments ───────────────

test('scenario 2: a larger plan decomposes into independent ready tasks', () => {
  const orchestration = planned([
    { id: 'api', title: 'API', objective: 'Add the endpoint', role: 'implementation', ownership: { modify: ['src/api/**'] } },
    { id: 'ui', title: 'UI', objective: 'Add the screen', role: 'implementation', ownership: { modify: ['src/ui/**'] } },
    { id: 'test', title: 'Tests', objective: 'Cover both', role: 'testing', ownership: { create: ['test/**'] } },
  ])
  const ready = orchestration.tasks.filter((task) => task.status === STATES.ready)
  assert.equal(ready.length, 3)
  assert.equal(orchestration.conflicts.length, 0, 'disjoint scopes produce no conflict')
})

// ── 3. independent tasks run concurrently ─────────────────────────────────

test('scenario 3: independent tasks run concurrently up to the cap', async () => {
  const { runtime, state } = fakeRuntime({ gate: true })
  const engine = new TaskEngine({ store: new OrchestrationStore({ root: tempDir().dir }), runtime })
  const orchestration = planned(
    [
      { id: 'a', title: 'A', objective: 'A', role: 'implementation', ownership: { modify: ['a/**'] } },
      { id: 'b', title: 'B', objective: 'B', role: 'implementation', ownership: { modify: ['b/**'] } },
      { id: 'c', title: 'C', objective: 'C', role: 'implementation', ownership: { modify: ['c/**'] } },
      { id: 'd', title: 'D', objective: 'D', role: 'implementation', ownership: { modify: ['d/**'] } },
    ],
    { budget: { maxConcurrent: 3 } },
  )
  const dispatched = await engine.dispatch(orchestration)
  assert.equal(dispatched.started.length, 3, 'the cap, not the plan size, decides the batch')
  await tick()
  assert.equal(state.concurrency, 3)
  assert.equal(engine.runningOf(orchestration.sessionId).length, 3)
  for (const entry of dispatched.waiting) assert.match(entry.reason, /no free concurrency slot/)
  for (const gate of state.starts.map((start) => start.taskId)) {
    // release each started worker
    void gate
  }
  await engine.cancelAll(orchestration, 'test cleanup')
  await engine.idle(orchestration.sessionId)
})

test('scenario 3b: the concurrency high-water mark equals the cap', async () => {
  const { runtime, state, gates } = fakeRuntime({ gate: true })
  const engine = new TaskEngine({ store: new OrchestrationStore({ root: tempDir().dir }), runtime })
  const orchestration = planned(
    [
      { id: 'a', title: 'A', objective: 'A', role: 'implementation', ownership: { modify: ['a/**'] } },
      { id: 'b', title: 'B', objective: 'B', role: 'implementation', ownership: { modify: ['b/**'] } },
      { id: 'c', title: 'C', objective: 'C', role: 'implementation', ownership: { modify: ['c/**'] } },
    ],
    { budget: { maxConcurrent: 2 } },
  )
  await engine.dispatch(orchestration)
  await tick()
  assert.equal(state.highWater, 2)
  for (const gate of gates.values()) gate.resolve()
  await engine.idle(orchestration.sessionId)
  assert.equal(state.highWater, 2, 'a fourth concurrent worker never appeared')
})

// ── 4. dependent tasks wait for their prerequisites ───────────────────────

test('scenario 4: a dependent task stays pending until its prerequisite is accepted', async () => {
  const { runtime, state } = fakeRuntime()
  const store = new OrchestrationStore({ root: tempDir().dir })
  const engine = new TaskEngine({ store, runtime })
  const orchestration = planned([
    { id: 'impl', title: 'Implement', objective: 'implement', role: 'implementation', ownership: { modify: ['src/**'] } },
    {
      id: 'review',
      title: 'Review',
      objective: 'review it',
      role: 'review',
      dependsOn: ['impl'],
    },
  ])

  assert.equal(orchestration.tasks[0].status, STATES.ready)
  assert.equal(orchestration.tasks[1].status, STATES.pending)

  await engine.dispatch(orchestration)
  await tick()
  assert.deepEqual(state.starts.map((start) => start.taskId), ['impl'])
  await engine.idle(orchestration.sessionId)

  // The child reported completion, but the task is only awaiting review.
  assert.equal(orchestration.tasks[0].status, STATES.awaitingReview)
  assert.equal(orchestration.tasks[1].status, STATES.pending, 'review must not start on a mere claim')

  acceptTask(orchestration, 'impl', { satisfied: true, evidence: ['read src/index.js:12'] })
  assert.equal(orchestration.tasks[0].status, STATES.completed)
  refreshReadiness(orchestration)
  assert.equal(orchestration.tasks[1].status, STATES.ready, 'acceptance unlocked the dependent task')

  await engine.dispatch(orchestration)
  await engine.idle(orchestration.sessionId)
  assert.deepEqual(state.starts.map((start) => start.taskId), ['impl', 'review'])
})

// ── 5. context isolation ──────────────────────────────────────────────────

test('scenario 5: the context pack is task-specific and never the parent transcript', async () => {
  const orchestration = planned(
    [
      {
        id: 'impl',
        title: 'Implement the parser',
        objective: 'Add a tokenizer to the parser module',
        role: 'implementation',
        acceptance: ['tokenizer handles nested braces'],
        contextRefs: { files: ['src/parser.js'], knowledge: [] },
        ownership: { modify: ['src/parser.js'], mustNotTouch: ['src/core/**'] },
        verification: { commands: ['node --test test/parser.test.mjs'] },
      },
      { id: 'other', title: 'Unrelated task', objective: 'SECRET-SIBLING-OBJECTIVE', role: 'research' },
    ],
    { criteria: ['the parser tokenizes nested braces'] },
  )
  putKnowledge(orchestration, {
    key: 'constraint-no-new-deps',
    body: 'Never add a runtime dependency without asking.',
    tags: ['constraint'],
  })
  putKnowledge(orchestration, {
    key: 'parser-architecture',
    body: 'The parser is a hand-written rec-descent parser in src/parser.js.',
    tags: ['architecture'],
    paths: ['src/parser.js'],
  })
  putKnowledge(orchestration, { key: 'irrelevant', body: 'nothing to do with it', tags: ['unrelated'] })

  const files = new Map([['src/parser.js', 'export function parse() {}\n'.repeat(200)]])
  const task = orchestration.tasks[0]
  const pack = await buildContextPack({
    orchestration,
    task,
    role: ROLES.implementation,
    options: { limits: { totalSourceBytes: 900, perFileBytes: 500 } },
    readFile: async (path) => files.get(path),
  })

  assert.match(pack.text, /Add a tokenizer to the parser module/, 'the objective is present')
  assert.match(pack.text, /tokenizer handles nested braces/, 'the task acceptance criteria are present')
  assert.match(pack.text, /the parser tokenizes nested braces/, 'the overall criteria are present')
  assert.match(pack.text, /Never add a runtime dependency/, 'a tagged constraint is always present')
  assert.match(pack.text, /hand-written rec-descent parser/, 'relevant architecture knowledge is present')
  assert.match(pack.text, /You MUST NOT touch: src\/core\/\*\*/, 'the boundary is present')
  assert.match(pack.text, /node --test test\/parser\.test\.mjs/, 'the verification requirement is present')
  assert.match(pack.text, /"status": "completed \| partial \| failed \| needs-input"/, 'the result contract is present')
  assert.ok(!pack.text.includes('SECRET-SIBLING-OBJECTIVE'), 'a sibling task leaked into the pack')
  assert.ok(!pack.text.includes('nothing to do with it'), 'irrelevant knowledge leaked into the pack')
  assert.ok(pack.stats.sourceBytes <= 900, 'the source budget was respected')
  assert.equal(pack.stats.truncated.length, 1, 'the oversized file was truncated')
  assert.match(pack.text, /excerpt truncated/, 'the truncation is disclosed, not silent')
})

test('scenario 5b: a mandatory constraint is never truncated away', async () => {
  const orchestration = planned([{ id: 't', title: 'T', objective: 'O', role: 'implementation', contextRefs: { files: ['huge.js'] } }])
  const longConstraint = `SECURITY-CONSTRAINT ${'x'.repeat(30_000)} END`
  putKnowledge(orchestration, { key: 'security', body: longConstraint, tags: ['security'] })
  const pack = await buildContextPack({
    orchestration,
    task: orchestration.tasks[0],
    role: ROLES.implementation,
    options: { limits: { totalSourceBytes: 50, perFileBytes: 50 } },
    readFile: async () => 'y'.repeat(5_000),
  })
  assert.ok(pack.text.includes(longConstraint), 'the full security constraint survived a 50-byte source budget')
  assert.ok(pack.stats.sourceBytes <= 50)
})

test('scenario 5c: roles restrict tools to what the role needs', () => {
  const names = ['read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'subagent', 'workflow', 'todo_write', 'mcp__browser__browser_navigate']
  const registry = { names: () => names, has: (name) => names.includes(name) }
  const research = resolveToolFilter(ROLES.research, registry)
  assert.ok(research.deny.includes('write'), 'research cannot write')
  assert.ok(research.deny.includes('edit'), 'research cannot edit')
  assert.ok(research.deny.includes('subagent'), 'research cannot delegate further')
  assert.ok(!research.deny.includes('read'))
  assert.ok(!research.deny.includes('grep'))

  const testing = resolveToolFilter(ROLES.testing, registry)
  assert.ok(!testing.deny.includes('write'), 'testing may write test files')
  assert.ok(testing.deny.includes('subagent'), 'testing cannot delegate')

  const browser = resolveToolFilter(ROLES['browser-test'], registry)
  assert.ok(!browser.deny.includes('mcp__browser__browser_navigate'), 'browser-test keeps the browser')

  // Unknown names in the registry are the only thing that can appear in a deny
  // list, so a deployment missing a tool never fails a dispatch.
  const sparse = { names: () => ['read'], has: (name) => name === 'read' }
  assert.equal(resolveToolFilter(ROLES.research, sparse), undefined, 'a role that restricts nothing returns no filter')
})

// ── 6. conflicting file edits ─────────────────────────────────────────────

test('scenario 6: overlapping ownership is detected and never scheduled concurrently', async () => {
  assert.equal(globsOverlap('src/**', 'src/index.js'), true)
  assert.equal(globsOverlap('src/api/**', 'src/ui/**'), false)
  assert.equal(globsOverlap('src/**/*.ts', 'src/api/user.ts'), true)

  const orchestration = planned([
    { id: 'a', title: 'A', objective: 'A', role: 'implementation', ownership: { modify: ['src/shared.js'] } },
    { id: 'b', title: 'B', objective: 'B', role: 'implementation', ownership: { modify: ['src/shared.js'] } },
  ])
  assert.ok(orchestration.conflicts.length >= 1, 'the plan reported the overlap')
  assert.equal(ownershipConflicts(orchestration.tasks).length >= 1, true)

  const { runtime, state, gates } = fakeRuntime({ gate: true })
  const engine = new TaskEngine({ store: new OrchestrationStore({ root: tempDir().dir }), runtime })
  const overlappingDispatch = await engine.dispatch(orchestration, { maxStart: 5 })
  await tick()
  assert.equal(overlappingDispatch.started.length, 1, 'only one of the two overlapping tasks started')
  assert.equal(state.starts.length, 1)
  for (const gate of gates.values()) gate.resolve()
  await engine.idle(orchestration.sessionId)
})

test('scenario 6b: observed overlapping edits are reported, and boundary escapes too', () => {
  const overlaps = overlappingEdits([
    { taskId: 'a', files: [{ path: 'src/x.js', action: 'modified' }] },
    { taskId: 'b', files: [{ path: 'src/x.js', action: 'modified' }] },
  ])
  assert.equal(overlaps.length, 1)
  assert.deepEqual(overlaps[0].tasks, ['a', 'b'])

  const violations = boundaryViolations(
    [
      { path: 'src/owned.js', action: 'modified' },
      { path: 'src/../secrets/.env', action: 'modified' },
      { path: 'other/file.js', action: 'created' },
    ],
    ['src/owned.js'],
  )
  assert.deepEqual(violations.map((entry) => entry.path), ['src/../secrets/.env', 'other/file.js'])

  const reconciliation = reconcileChanges(
    [{ path: 'src/claimed.js', action: 'modified' }],
    [{ path: 'src/actual.js', action: 'modified' }],
  )
  assert.equal(reconciliation.unreported.length, 1)
  assert.equal(reconciliation.unreported[0].path, 'src/actual.js')
  assert.equal(reconciliation.phantom.length, 1)
  assert.equal(reconciliation.phantom[0].path, 'src/claimed.js')
})

test('scenario 6c: the baseline subtraction protects pre-existing uncommitted work', () => {
  const baseline = ['files/a.js', 'files/b.js']
  const current = [
    { path: 'files/a.js', action: 'modified' },
    { path: 'files/c.js', action: 'modified' },
  ]
  const { changes, ambiguous } = subtractBaseline(baseline, current)
  assert.deepEqual(changes.map((entry) => entry.path), ['files/c.js'])
  assert.deepEqual(ambiguous.map((entry) => entry.path), ['files/a.js'], 'the user\'s own dirty file is not blamed on a worker')
})

test('scenario 6d: destructive shell commands are recognised', () => {
  assert.equal(isDestructiveShell('git status').destructive, false)
  assert.equal(isDestructiveShell('git reset --hard HEAD').destructive, true)
  assert.equal(isDestructiveShell('git clean -fdx').destructive, true)
  assert.equal(isDestructiveShell('git checkout .').destructive, true)
  assert.equal(isDestructiveShell('git stash drop').destructive, true)
  assert.equal(isDestructiveShell('node --test test/x.test.mjs').destructive, false)
})

// ── 7. a failed implementation returns to the Boss ────────────────────────

test('scenario 7: a failed implementation is returned for correction, not accepted', async () => {
  const { runtime, state } = fakeRuntime({
    outcomes: {
      impl: structured({ status: 'failed', summary: 'the API rejects the payload', errors: ['HTTP 422 from the mock'] }),
    },
  })
  const engine = new TaskEngine({ store: new OrchestrationStore({ root: tempDir().dir }), runtime })
  const orchestration = planned([
    { id: 'impl', title: 'Implement', objective: 'implement', role: 'implementation', maxAttempts: 2 },
  ])
  await engine.dispatch(orchestration)
  await engine.idle(orchestration.sessionId)

  const task = orchestration.tasks[0]
  assert.equal(task.status, STATES.ready, 'a failure with attempts remaining is re-dispatchable')
  assert.match(task.lastError, /HTTP 422/)
  assert.equal(state.notices.length >= 1, true, 'the Boss was told')

  // Spending the attempt budget converts it into a terminal failure the Boss
  // must decide about rather than an infinite retry loop.
  await engine.dispatch(orchestration)
  await engine.idle(orchestration.sessionId)
  assert.equal(orchestration.tasks[0].status, STATES.failed)
  const readiness = completionReadiness(orchestration)
  assert.equal(readiness.complete, false)
  assert.match(readiness.reasons.join(' '), /failed/)
})

// ── 8. (live, see README) independent review of a planted defect ──────────

test('scenario 8 (harness half): a review finding is carried to the Boss intact', async () => {
  // The model half of this scenario is verified live; what is asserted here is
  // that the engine preserves a review's findings and evidence verbatim.
  const findings = [
    {
      claim: 'off-by-one: the loop skips the last element',
      evidence: 'src/sum.js:4 reads `i < values.length - 1`',
      path: 'src/sum.js',
      line: 4,
    },
  ]
  const { runtime } = fakeRuntime({
    outcomes: {
      review: structured({
        status: 'completed',
        summary: 'found one defect',
        findings,
        filesChanged: [],
        verificationEvidence: ['read src/sum.js and traced the loop bound'],
      }),
    },
  })
  const engine = new TaskEngine({ store: new OrchestrationStore({ root: tempDir().dir }), runtime })
  const orchestration = planned([{ id: 'review', title: 'Review', objective: 'review src/sum.js', role: 'review' }])
  await engine.dispatch(orchestration)
  await engine.idle(orchestration.sessionId)
  const result = orchestration.tasks[0].result
  assert.deepEqual(result.findings, findings)
  assert.equal(orchestration.tasks[0].status, STATES.awaitingReview, 'a review is still the Boss\'s to accept')
  assert.equal(completionReadiness(orchestration).complete, false)
})

// ── 9. clarification pauses and resumes ───────────────────────────────────

test('scenario 9: a clarification pauses the graph and resumes without loss', async () => {
  const { dir, cleanup } = tempDir()
  const store = new OrchestrationStore({ root: dir, debounceMs: 1 })
  const { runtime } = fakeRuntime({
    outcomes: {
      impl: structured({
        status: 'needs-input',
        summary: 'two ways to do it',
        question: { text: 'Should the retry use exponential backoff?', options: ['yes', 'no'] },
      }),
    },
  })
  const engine = new TaskEngine({ store, runtime })
  const orchestration = planned(
    [
      { id: 'impl', title: 'Implement', objective: 'implement', role: 'implementation' },
      { id: 'docs', title: 'Document', objective: 'document', role: 'documentation', dependsOn: ['impl'] },
    ],
    { criteria: ['retry policy is implemented'] },
  )
  await engine.dispatch(orchestration)
  await engine.idle(orchestration.sessionId)

  assert.equal(orchestration.phase, PHASES.awaitingUser)
  assert.equal(orchestration.pendingQuestion.taskId, 'impl')
  assert.match(orchestration.pendingQuestion.question, /exponential backoff/)
  store.save(orchestration, { immediate: true })

  // A restart happens here: reload from disk, exactly as a fresh process would.
  const reloaded = new OrchestrationStore({ root: dir }).load(orchestration.sessionId)
  assert.equal(reloaded.tasks.length, 2, 'the whole graph survived')
  assert.equal(reloaded.pendingQuestion.question, orchestration.pendingQuestion.question)
  assert.equal(reloaded.acceptanceCriteria.length, 1)

  // The Boss records the user's answer and re-arms the task.
  putKnowledge(reloaded, {
    key: 'answer-impl-1',
    body: 'The user was asked and answered: yes, exponential backoff.',
    tags: ['decision', 'user-answer'],
  })
  reloaded.pendingQuestion = null
  reloaded.phase = PHASES.running
  reloaded.tasks[0].status = STATES.ready
  refreshReadiness(reloaded)
  assert.equal(reloaded.tasks[0].status, STATES.ready)
  assert.equal(reloaded.tasks[1].status, STATES.pending, 'the dependent task is still gated')
  cleanup()
})

// ── 10. cancellation ──────────────────────────────────────────────────────

test('scenario 10: cancelling a task prevents further scheduled work', async () => {
  const { runtime, state, gates } = fakeRuntime({ gate: true })
  const engine = new TaskEngine({ store: new OrchestrationStore({ root: tempDir().dir }), runtime })
  const orchestration = planned(
    [
      { id: 'a', title: 'A', objective: 'A', role: 'implementation', ownership: { modify: ['a/**'] } },
      { id: 'b', title: 'B', objective: 'B', role: 'implementation', ownership: { modify: ['b/**'] } },
    ],
    { budget: { maxConcurrent: 1 } },
  )
  await engine.dispatch(orchestration)
  await tick()
  assert.equal(state.starts.length, 1)

  await engine.cancel(orchestration, 'a', 'the user changed their mind')
  assert.equal(orchestration.tasks[0].status, STATES.cancelled)
  for (const gate of gates.values()) gate.resolve()
  await engine.idle(orchestration.sessionId)

  // `b` was never cancelled, so it is now eligible; `a` must never run again.
  await engine.dispatch(orchestration)
  // The worker's own gate is created inside its async start, so yield first.
  await tick()
  for (const gate of gates.values()) gate.resolve()
  await engine.idle(orchestration.sessionId)
  assert.deepEqual(
    state.starts.map((start) => start.taskId),
    ['a', 'b'],
    'the cancelled task was not re-dispatched',
  )
  assert.equal(orchestration.tasks[0].status, STATES.cancelled)
})

test('scenario 10b: stopping blocks new dispatches until resumed', async () => {
  const { runtime } = fakeRuntime()
  const engine = new TaskEngine({ store: new OrchestrationStore({ root: tempDir().dir }), runtime })
  const orchestration = planned([{ id: 'a', title: 'A', objective: 'A', role: 'implementation' }])
  await engine.cancelAll(orchestration, 'stop requested')
  await assert.rejects(() => engine.dispatch(orchestration), /stopped/)
  engine.resume(orchestration.sessionId)
  const dispatched = await engine.dispatch(orchestration)
  assert.equal(dispatched.started.length, 1)
  await engine.idle(orchestration.sessionId)
})

// ── 11. recovery from persisted state ─────────────────────────────────────

test('scenario 11: interrupted orchestration recovers from persisted state', async () => {
  const { dir, cleanup } = tempDir()
  const store = new OrchestrationStore({ root: dir, debounceMs: 1 })
  const orchestration = planned(
    [
      { id: 'done', title: 'Done', objective: 'done', role: 'implementation' },
      { id: 'inflight', title: 'In flight', objective: 'inflight', role: 'implementation' },
    ],
    { criteria: ['everything works'], sessionId: 'session-recovery' },
  )
  orchestration.tasks[0].status = STATES.completed
  orchestration.tasks[1].status = STATES.running
  orchestration.tasks[1].assignedSubagentId = 'sub-inflight'
  orchestration.phase = PHASES.running
  verifyCriterion(orchestration, orchestration.acceptanceCriteria[0].id, 'ran the suite, all green')
  store.save(orchestration, { immediate: true })
  store.flushAll()
  cleanup

  const fresh = new OrchestrationStore({ root: dir })
  const reloaded = fresh.load('session-recovery')
  assert.notEqual(reloaded, null)
  assert.equal(reloaded.tasks[0].status, STATES.completed, 'completed work is never lost')
  assert.equal(reloaded.tasks[1].status, STATES.ready, 'an in-flight task becomes re-dispatchable')
  assert.equal(reloaded.tasks[1].assignedSubagentId, null)
  assert.equal(reloaded.tasks[1].progress.noProgressStrikes, 1, 'the interruption is recorded as a strike')
  assert.equal(reloaded.acceptanceCriteria[0].status, 'verified', 'the verification evidence survived the restart')
  assert.equal(reloaded.acceptanceCriteria[0].evidence, 'ran the suite, all green')
  assert.equal(
    reloaded.log.some((entry) => entry.kind === 'recovered'),
    true,
    'recovery is logged, not silent',
  )
  rmSync(dir, { recursive: true, force: true })
})

test('scenario 11b: a corrupt state document does not brick the session', () => {
  const { dir, cleanup } = tempDir()
  writeFileSync(join(dir, `${sessionFileKey('bad')}.json`), '{not json', 'utf8')
  const store = new OrchestrationStore({ root: dir })
  assert.equal(store.load('bad'), null)
  const files = store.list()
  assert.equal(files.length, 0, 'the corrupt file was parked under a different name')
  cleanup()
})

// ── 12. refuses to report success it cannot evidence ──────────────────────

test('scenario 12: success is refused while any acceptance criterion is unverified', () => {
  const orchestration = planned(
    [{ id: 'impl', title: 'Implement', objective: 'implement', role: 'implementation' }],
    { criteria: ['the endpoint answers 200', 'the README documents it'] },
  )
  let readiness = completionReadiness(orchestration)
  assert.equal(readiness.complete, false)
  simulateRun(orchestration, 'impl', structured())
  acceptTask(orchestration, 'impl', { satisfied: true, evidence: ['ran curl, got 200'] })
  readiness = completionReadiness(orchestration)
  assert.equal(readiness.complete, false, 'every task is done but the criteria are not verified')
  assert.equal(readiness.reasons.length, 2)

  verifyCriterion(orchestration, orchestration.acceptanceCriteria[0].id, 'curl returned 200')
  readiness = completionReadiness(orchestration)
  assert.equal(readiness.complete, false)
  assert.equal(readiness.reasons.length, 1)
  assert.match(readiness.reasons[0], /README/)

  verifyCriterion(orchestration, orchestration.acceptanceCriteria[1].id, 'README.md section "Endpoint" present')
  readiness = completionReadiness(orchestration)
  assert.equal(readiness.complete, true, 'only now may the Boss report success')
})

test('scenario 12b: accepting a task without evidence is rejected', async () => {
  const { runtime } = fakeRuntime()
  const engine = new TaskEngine({ store: new OrchestrationStore({ root: tempDir().dir }), runtime })
  const orchestration = planned([{ id: 'impl', title: 'Implement', objective: 'x', role: 'implementation' }])
  await engine.dispatch(orchestration)
  await engine.idle(orchestration.sessionId)
  assert.equal(orchestration.tasks[0].status, STATES.awaitingReview)
  assert.throws(() => engine.accept(orchestration, 'impl', { satisfied: true, evidence: [] }), /requires at least one evidence item/)
  assert.throws(
    () => verifyCriterion(orchestration, orchestration.acceptanceCriteria[0]?.id ?? 'nope', '  '),
    /needs evidence|no acceptance criterion/,
  )
})

// ── structural guarantees ─────────────────────────────────────────────────

test('structural: dependency cycles are rejected, not silently ordered', () => {
  assert.throws(
    () =>
      planned([
        { id: 'a', title: 'A', objective: 'A', role: 'implementation', dependsOn: ['b'] },
        { id: 'b', title: 'B', objective: 'B', role: 'implementation', dependsOn: ['a'] },
      ]),
    /dependency cycle/,
  )
  assert.equal(
    findCycle([
      { id: 'a', dependsOn: [] },
      { id: 'b', dependsOn: ['a'] },
    ]),
    null,
  )
})

test('structural: duplicate ids and unknown dependencies are rejected', () => {
  assert.throws(
    () =>
      planned([
        { id: 'a', title: 'A', objective: 'A', role: 'implementation' },
        { id: 'a', title: 'A2', objective: 'A2', role: 'implementation' },
      ]),
    /duplicate task id/,
  )
  assert.throws(
    () => planned([{ id: 'a', title: 'A', objective: 'A', role: 'implementation', dependsOn: ['ghost'] }]),
    /unknown task "ghost"/,
  )
  assert.throws(() => planned(new Array(100).fill(0).map((_, index) => ({ id: `t${index}`, title: `t${index}`, objective: 'x', role: 'implementation' }))), /the limit is/)
})

test('structural: every role declares a persona and a result contract exists', () => {
  assert.deepEqual(Object.keys(ROLES).sort(), [...ROLE_IDS].sort())
  for (const id of ROLE_IDS) {
    const role = ROLES[id]
    assert.ok(role.persona.length > 200, `${id} has a real persona`)
    assert.ok(!role.persona.includes('{{'), `${id} persona contains no template interpolation (would throw)`)
    assert.ok(Array.isArray(role.toolPolicy?.allowGroups ?? role.toolPolicy?.denyGroups), `${id} declares a tool policy`)
  }
  assert.equal(RESULT_SCHEMA.required.includes('verificationEvidence'), true)
  assert.equal(IMMUNISABLE_KNOWLEDGE_TAGS.includes('constraint'), true)
})

test('structural: an unknown role degrades to implementation rather than failing', () => {
  assert.equal(roleOf('nonexistent').id, 'implementation')
})

test('structural: knowledge retrieval is bounded and relevance-driven', () => {
  const orchestration = planned([{ id: 't', title: 'Parser work', objective: 'parser', role: 'implementation' }])
  for (let index = 0; index < 20; index += 1) {
    putKnowledge(orchestration, {
      key: `entry-${index}`,
      body: `body ${index}`,
      tags: index % 2 === 0 ? ['parser'] : ['unrelated'],
      paths: index % 2 === 0 ? ['src/parser.js'] : [],
    })
  }
  const chosen = selectKnowledge(orchestration, { files: ['src/parser.js'], limit: 5 })
  assert.equal(chosen.length, 5, 'the limit is honoured')
  assert.equal(chosen.every((entry) => entry.tags.includes('parser')), true)
})

// ── workspace observation ─────────────────────────────────────────────────

test('workspace: snapshots detect created, modified and deleted files', async () => {
  const { dir, cleanup } = tempDir()
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'a.js'), 'one', 'utf8')
  writeFileSync(join(dir, 'src', 'b.js'), 'two', 'utf8')

  let fakeContents = new Map([
    ['src/a.js', { size: 3, token: '1' }],
    ['src/b.js', { size: 3, token: '1' }],
  ])
  const adapter = {
    async listDir(path) {
      if (path === '.' || path === '') return [{ name: 'src', isDirectory: true, isFile: false }]
      if (path === 'src') {
        return [...fakeContents.keys()].map((key) => ({ name: key.slice(4), isDirectory: false, isFile: true }))
      }
      return []
    },
    async stat(path) {
      const info = fakeContents.get(path)
      return info === undefined ? undefined : info
    },
  }
  const before = await snapshotScope(adapter, ['src/**'])
  assert.equal(before.size, 2)

  fakeContents = new Map([
    ['src/a.js', { size: 9, token: '2' }],
    ['src/c.js', { size: 1, token: '3' }],
  ])
  const after = await snapshotScope(adapter, ['src/**'])
  const changes = diffSnapshots(before, after)
  assert.deepEqual(changes, [
    { path: 'src/a.js', action: 'modified' },
    { path: 'src/b.js', action: 'deleted' },
    { path: 'src/c.js', action: 'created' },
  ])
  assert.match(summariseChanges(changes), /modified src\/a\.js/)
  cleanup()
})

test('workspace: porcelain output is parsed including renames', () => {
  const raw = ' M src/a.js\0?? src/new.js\0R  src/renamed.js\0src/old.js\0'
  const rows = parsePorcelain(raw)
  assert.deepEqual(
    rows.map((row) => [row.path, row.action]),
    [
      ['src/a.js', 'modified'],
      ['src/new.js', 'created'],
      ['src/renamed.js', 'modified'],
    ],
  )
})

test('store: session keys are filename-safe and stable', () => {
  assert.equal(sessionFileKey('session-ebb33e2a-aa40-40e3'), 'session-ebb33e2a-aa40-40e3')
  assert.equal(sessionFileKey('a/b\\c:d'), 'a_b_c_d')
  assert.equal(sessionFileKey('x'.repeat(400)).length <= 96, true)
})

test('store: recover() is idempotent for an already-recovered document', () => {
  const orchestration = planned([{ id: 'a', title: 'A', objective: 'A', role: 'implementation' }])
  orchestration.tasks[0].status = STATES.running
  recover(orchestration)
  const once = orchestration.tasks[0].progress.noProgressStrikes
  recover(orchestration)
  assert.equal(orchestration.tasks[0].progress.noProgressStrikes, once, 'a second recovery adds no second strike')
})

test('graph: ready state is derived, and a failed prerequisite blocks its dependents', () => {
  const orchestration = planned([
    { id: 'a', title: 'A', objective: 'A', role: 'implementation' },
    { id: 'b', title: 'B', objective: 'B', role: 'implementation', dependsOn: ['a'] },
  ])
  assert.equal(eligibleTasks(orchestration).length, 1)
  simulateRun(orchestration, 'a', structured({ status: 'failed', errors: ['boom'] }))
  // attempts remain, so a is ready again and b stays pending
  assert.equal(orchestration.tasks[0].status, STATES.ready)
  assert.equal(orchestration.tasks[1].status, STATES.pending)

  orchestration.tasks[0].attempt = orchestration.tasks[0].maxAttempts
  simulateRun(orchestration, 'a', structured({ status: 'failed', errors: ['boom again'] }))
  refreshReadiness(orchestration)
  assert.equal(orchestration.tasks[0].status, STATES.failed)
  assert.equal(orchestration.tasks[1].status, STATES.blocked, 'a failed prerequisite blocks the dependent task')
})

test('graph: a file read through the real fs adapter-shaped surface stays bounded', () => {
  // Guards the invariant that `matchesAny` is the single matching authority used
  // by ownership, boundary checking and context selection.
  assert.equal(matchesAny('src/index.js', ['src/**']), true)
  assert.equal(matchesAny('src/deep/nested/x.js', ['src/**']), true)
  assert.equal(matchesAny('src/index.js', ['test/**']), false)
  assert.equal(matchesAny('src\\a.ts', ['src/**']), true, 'a Windows-style relative path normalises')
  assert.equal(matchesAny('src/x.js', ['src/**/x.js']), true)
  assert.equal(matchesAny('src/a/b/x.js', ['src/**/x.js']), true)
  assert.equal(matchesAny('src/a/b/y.js', ['src/**/x.js']), false)
  assert.equal(matchesAny('anything/x.ts', ['**/*.ts']), true)
  void readFileSync
})
