// Dashboard render fixture.
//
// Writes one orchestration document through the SAME modules the engine uses
// (`graph.js` + `store.js`), so the panel is exercised against a real persisted
// document rather than a hand-shaped JSON blob. `--clean` removes it again.
//
// This exists only to verify the render path end to end (state file -> HTTP route
// -> SSE -> DOM). It is not part of the shipped feature, and the document it
// writes is deleted by `--clean`.

import { createOrchestration, planTasks, putKnowledge, recordResult, acceptTask, verifyCriterion } from '../graph.js'
import { OrchestrationStore } from '../store.js'

const sessionId = process.argv[2]
if (typeof sessionId !== 'string' || sessionId.length === 0) {
  console.error('usage: node tools/dashboard-fixture.mjs <sessionId> [--clean]')
  process.exit(1)
}
const root = `${process.env.DSH_HOME ?? `${process.env.USERPROFILE}\\.dsh`}\\storages\\agent-team`
const store = new OrchestrationStore({ root })

if (process.argv.includes('--clean')) {
  const removed = store.remove(sessionId)
  console.log(removed ? `removed fixture state for ${sessionId}` : `no fixture state for ${sessionId}`)
  process.exit(0)
}

const orchestration = createOrchestration({
  sessionId,
  goal: 'Add a CSV export endpoint and its UI button, with tests and a review.',
  acceptanceCriteria: [
    'GET /export.csv returns 200 with a text/csv body',
    'the Export button downloads a file in the browser',
  ],
  budget: { maxConcurrent: 3 },
})

planTasks(orchestration, [
  {
    id: 'api',
    title: 'CSV export endpoint',
    objective: 'Add GET /export.csv streaming the rows as text/csv.',
    role: 'implementation',
    acceptance: ['returns text/csv', 'streams without buffering the whole table'],
    ownership: { modify: ['src/api/export.js'], readOnly: ['src/api/index.js'] },
    verification: { tests: ['node --test test/api/export.test.mjs'] },
  },
  {
    id: 'ui',
    title: 'Export button',
    objective: 'Add an Export button that triggers the download.',
    role: 'implementation',
    ownership: { modify: ['src/ui/Toolbar.jsx'] },
  },
  {
    id: 'tests',
    title: 'Cover the endpoint',
    objective: 'Add tests for the CSV endpoint.',
    role: 'testing',
    dependsOn: ['api'],
    ownership: { create: ['test/api/export.test.mjs'] },
  },
  {
    id: 'review',
    title: 'Independent review',
    objective: 'Review the endpoint and the UI change.',
    role: 'review',
    dependsOn: ['api', 'ui'],
  },
])

putKnowledge(orchestration, {
  key: 'repo-conventions',
  body: 'Handlers are plain functions in src/api, one per file, exported as default.',
  tags: ['architecture'],
  paths: ['src/api'],
})
putKnowledge(orchestration, {
  key: 'no-new-deps',
  body: 'No new runtime dependencies without an explicit decision.',
  tags: ['constraint'],
})

// api: completed and accepted with evidence
orchestration.tasks[0].status = 'running'
orchestration.tasks[0].attempt += 1
recordResult(orchestration, 'api', {
  status: 'completed',
  summary: 'Added the streaming CSV handler and wired it into the router.',
  filesChanged: [
    { path: 'src/api/export.js', action: 'created' },
    { path: 'src/api/index.js', action: 'modified' },
  ],
  findings: [],
  testsRun: [{ command: 'node --test test/api/export.test.mjs', outcome: 'passed', detail: '4 passed' }],
  verificationEvidence: ['curl -s localhost:3000/export.csv -o /tmp/x.csv; head -1 /tmp/x.csv -> "id,name"'],
  errors: [],
  blockers: [],
  decisionsNeeded: [],
  assumptions: ['the table is at most a few thousand rows'],
  question: null,
  notes: '',
})
orchestration.tasks[0].assignedSubagentId = 'session-fixture-api'
acceptTask(orchestration, 'api', { satisfied: true, evidence: ['ran the endpoint; header row is id,name'] })
verifyCriterion(orchestration, orchestration.acceptanceCriteria[0].id, 'curl returned 200 with a text/csv body')

// ui: completed, awaiting review
orchestration.tasks[1].status = 'running'
orchestration.tasks[1].attempt += 1
recordResult(orchestration, 'ui', {
  status: 'completed',
  summary: 'Added the Export button and its handler.',
  filesChanged: [{ path: 'src/ui/Toolbar.jsx', action: 'modified' }],
  findings: [],
  testsRun: [],
  verificationEvidence: ['read the rendered toolbar in the browser; button is present'],
  errors: [],
  blockers: [],
  decisionsNeeded: [],
  assumptions: [],
  question: null,
  notes: '',
})
orchestration.tasks[1].assignedSubagentId = 'session-fixture-ui'

// tests: running right now
orchestration.tasks[2].status = 'running'
orchestration.tasks[2].startedAt = Date.now() - 74_000
orchestration.tasks[2].assignedSubagentId = 'session-fixture-tests'

store.save(orchestration, { immediate: true })
console.log(`wrote fixture orchestration for ${sessionId}: ${orchestration.tasks.map((t) => `${t.id}=${t.status}`).join(' ')}`)
