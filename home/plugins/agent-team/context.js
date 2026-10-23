// Agent Team — the bounded context pack.
//
// ── Why this module exists ─────────────────────────────────────────────────
// "Do not simply copy the Boss Agent's entire conversation history into every
// sub-agent" is the requirement this file implements. The `spawn` provider
// already gives us a child with an EMPTY conversation (`inheritsParentContext:
// false`), so the risk is not leakage — it is the opposite: a child that knows
// nothing produces plausible work anchored to nothing. The pack is the answer:
// the *minimum sufficient* context for one assignment, assembled per dispatch,
// with every byte accounted for.
//
// ── What is in the pack, and what is not ──────────────────────────────────
//   in   the assignment, its acceptance criteria, the role, the boundaries,
//        the Boss's decisions that this task depends on, the relevant project
//        knowledge, the declared source files, the role's tool surface, and the
//        exact result contract.
//   out  the parent conversation, sibling tasks' transcripts, tool output,
//        unrelated source files, and repeated documentation.
//
// ── The truncation rule ───────────────────────────────────────────────────
// Bytes are budgeted for SOURCE EXCERPTS ONLY. Requirements, security
// constraints, architectural decisions and boundaries are always inlined in
// full, because truncating one of those is how a child "correctly" implements
// the wrong thing. A truncated file says so, in the pack, with its real size, so
// the child can ask for more through `decisionsNeeded` instead of guessing.

/** Default caps. Deliberately generous per file, tight in total. */
export const DEFAULT_CONTEXT_LIMITS = Object.freeze({
  /** Maximum bytes of source excerpt across the whole pack. */
  totalSourceBytes: 24_000,
  /** Maximum bytes of any one file. */
  perFileBytes: 8_000,
  /** Maximum distinct source files pulled in without an explicit request. */
  maxFiles: 12,
  /** Maximum knowledge entries inlined (tagged constraints are exempt). */
  maxKnowledge: 8,
  /** Whether to state the role's tool surface. */
  includeToolSurface: true,
})

/**
 * Knowledge tags whose entries are ALWAYS included, in full, for every task.
 * These carry the requirements and constraints that must never be lost, so they
 * are exempt from both the entry cap and the byte cap.
 */
export const IMMUNISABLE_KNOWLEDGE_TAGS = Object.freeze([
  'requirement',
  'requirements',
  'constraint',
  'constraints',
  'security',
  'decision',
  'architecture',
])

/** Whether a knowledge entry must appear in every pack regardless of relevance. */
export function isMandatoryKnowledge(entry) {
  const tags = (entry?.tags ?? []).map((tag) => String(tag).toLowerCase())
  return tags.some((tag) => IMMUNISABLE_KNOWLEDGE_TAGS.includes(tag))
}

/**
 * Read one file for the pack, honouring the per-file cap.
 *
 * Returns `undefined` when the file cannot be read: a missing context file is
 * information the child needs ("the path you were given does not exist"), not a
 * reason to fail the dispatch.
 * @param {(path: string, signal?: AbortSignal) => Promise<string | undefined>} readFile
 * @param {string} path
 * @param {number} cap
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ path: string, text: string, bytes: number, keptBytes: number, truncated: boolean } | { path: string, missing: true, reason: string }>}
 */
export async function readExcerpt(readFile, path, cap, signal) {
  let raw
  try {
    raw = await readFile(path, signal)
  } catch (error) {
    return { path, missing: true, reason: error?.message ?? String(error) }
  }
  if (raw === undefined || raw === null) {
    return { path, missing: true, reason: 'not found' }
  }
  const text = typeof raw === 'string' ? raw : String(raw)
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= cap) return { path, text, bytes, keptBytes: bytes, truncated: false }
  // Truncate on a character boundary so the excerpt is always valid UTF-8.
  let kept = text.slice(0, cap)
  while (Buffer.byteLength(kept, 'utf8') > cap) kept = kept.slice(0, -1)
  return { path, text: kept, bytes, keptBytes: Buffer.byteLength(kept, 'utf8'), truncated: true }
}

/**
 * Build the context pack for one assignment.
 *
 * @param {object} input
 * @param {object} input.orchestration - canonical state (graph.js)
 * @param {object} input.task - the task being dispatched
 * @param {object} input.role - role entry (roles.js)
 * @param {object} [input.options]
 * @param {number} [input.options.limits] - overrides for DEFAULT_CONTEXT_LIMITS
 * @param {(path: string, signal?: AbortSignal) => Promise<string | undefined>} [input.readFile]
 *   file reader; omit to skip source excerpts entirely
 * @param {AbortSignal} [input.signal]
 * @param {object[]} [input.decisions] - Boss decisions already made that this
 *   task depends on, as `{ text, at }` rows
 * @param {string[]} [input.toolSurface] - the tools the child will actually see
 * @returns {Promise<{ text: string, stats: object }>}
 */
export async function buildContextPack(input) {
  const limits = { ...DEFAULT_CONTEXT_LIMITS, ...(input.options?.limits ?? {}) }
  const { orchestration, task, role } = input
  const sections = []
  const stats = {
    sourceBytes: 0,
    files: [],
    knowledgeKeys: [],
    truncated: [],
    missing: [],
  }

  // ── 1. the assignment (never truncated) ──────────────────────────────────
  sections.push(
    [
      '# Assignment',
      '',
      `Task ID: ${task.id}${task.parentId === null || task.parentId === undefined ? '' : ` (parent: ${task.parentId})`}`,
      `Role: ${role.title} (${role.id})`,
      `Title: ${task.title}`,
      '',
      '## Objective',
      '',
      task.objective || task.title,
      '',
      '## Acceptance criteria for this task',
      '',
      ...(task.acceptance.length === 0
        ? ['(none stated — treat the objective itself as the criterion)']
        : task.acceptance.map((entry) => `- ${entry}`)),
    ].join('\n'),
  )

  // ── 2. the overall goal and its acceptance criteria ───────────────────────
  if (orchestration.goal.length > 0) {
    const lines = [
      '# Larger goal this assignment serves',
      '',
      orchestration.goal,
      '',
      'You are one task in a graph coordinated by a delegating agent. Complete',
      'your own assignment; do not attempt the whole goal, and do not declare the',
      'overall goal complete.',
    ]
    if ((orchestration.acceptanceCriteria ?? []).length > 0) {
      // The overall criteria are a requirement, not context: a worker that never
      // sees them cannot notice that its "correct" change breaks one of them.
      lines.push('', 'The overall goal is accepted only when ALL of these hold:')
      for (const criterion of orchestration.acceptanceCriteria) {
        lines.push(`- ${criterion.text}${criterion.status === 'verified' ? ' (already verified)' : ''}`)
      }
      lines.push('', 'Do not break any of these, and say so if your assignment conflicts with one.')
    }
    sections.push(lines.join('\n'))
  }

  // ── 3. boundaries (never truncated) ──────────────────────────────────────
  const boundary = describeBoundaries(task)
  if (boundary.length > 0) {
    sections.push(['# Boundaries — hard constraints', '', ...boundary].join('\n'))
  }

  // ── 4. requirements and decisions from the Boss (never truncated) ─────────
  const mandatory = orchestration.knowledge.filter(isMandatoryKnowledge)
  const mandatoryKeys = new Set(mandatory.map((entry) => entry.key))
  const decisions = (input.decisions ?? []).filter((entry) => typeof entry?.text === 'string')
  if (mandatory.length > 0 || decisions.length > 0) {
    const lines = ['# Requirements, constraints and decisions already made', '']
    for (const entry of mandatory) {
      lines.push(`## ${entry.key}`, '', entry.body, '')
      stats.knowledgeKeys.push(entry.key)
    }
    if (decisions.length > 0) {
      lines.push('## Decisions that constrain this assignment', '')
      for (const decision of decisions) lines.push(`- ${decision.text}`)
      lines.push('')
    }
    lines.push('These are binding. Follow them even where your own preference differs.')
    sections.push(lines.join('\n'))
  }

  // ── 5. relevant project knowledge (bounded, deduped) ─────────────────────
  const relevant = orchestration.knowledge
    .filter((entry) => !mandatoryKeys.has(entry.key))
    .filter((entry) => isRelevant(entry, task))
    .slice(0, limits.maxKnowledge)
  if (relevant.length > 0) {
    const lines = ['# Relevant project knowledge', '']
    for (const entry of relevant) {
      lines.push(`## ${entry.key}`, '', entry.body.slice(0, 2_000), '')
      stats.knowledgeKeys.push(entry.key)
    }
    sections.push(lines.join('\n'))
  }

  // ── 6. source excerpts (the only byte-budgeted section) ──────────────────
  const readFile = input.readFile
  const requestedFiles = task.contextRefs.files ?? []
  if (requestedFiles.length > 0 && typeof readFile === 'function') {
    const excerpts = []
    let remaining = limits.totalSourceBytes
    let count = 0
    for (const path of requestedFiles) {
      if (count >= limits.maxFiles) {
        stats.missing.push({ path, reason: `beyond the ${limits.maxFiles}-file cap for one assignment` })
        continue
      }
      if (remaining <= 0) {
        stats.missing.push({ path, reason: 'the source byte budget for this assignment was exhausted' })
        continue
      }
      const cap = Math.min(limits.perFileBytes, remaining)
      const excerpt = await readExcerpt(readFile, path, cap, input.signal)
      if (excerpt.missing === true) {
        stats.missing.push({ path, reason: excerpt.reason })
        continue
      }
      remaining -= excerpt.keptBytes
      stats.sourceBytes += excerpt.keptBytes
      stats.files.push({ path, bytes: excerpt.bytes, keptBytes: excerpt.keptBytes, truncated: excerpt.truncated })
      if (excerpt.truncated) stats.truncated.push({ path, bytes: excerpt.bytes, keptBytes: excerpt.keptBytes })
      excerpts.push(renderExcerpt(excerpt))
      count += 1
    }
    if (excerpts.length > 0) {
      sections.push(['# Source context', '', ...excerpts].join('\n\n'))
    }
    if (stats.missing.length > 0) {
      sections.push(
        [
          '# Context that could not be supplied',
          '',
          ...stats.missing.map((entry) => `- ${entry.path} — ${entry.reason}`),
          '',
          'If one of these is necessary, say so in `decisionsNeeded`; the delegating',
          'agent can widen the context for a follow-up assignment. Do not invent its',
          'contents.',
        ].join('\n'),
      )
    }
  }

  // ── 7. the tool surface ──────────────────────────────────────────────────
  if (limits.includeToolSurface && Array.isArray(input.toolSurface) && input.toolSurface.length > 0) {
    sections.push(
      [
        '# Tools you have',
        '',
        input.toolSurface.map((name) => `- ${name}`).join('\n'),
        '',
        'Tools not in this list are not available to you. If the assignment needs',
        'one, report it as a blocker rather than attempting a workaround that',
        'violates the boundaries above.',
      ].join('\n'),
    )
  }

  // ── 8. verification and reporting ────────────────────────────────────────
  sections.push(renderReportingSection(task, role))

  return { text: sections.join('\n\n'), stats }
}

/** Render the boundaries block. Empty when the task declares none. */
function describeBoundaries(task) {
  const lines = []
  const ownership = task.ownership ?? {}
  if (ownership.create?.length > 0) lines.push(`- You MAY create: ${ownership.create.join(', ')}`)
  if (ownership.modify?.length > 0) lines.push(`- You MAY modify: ${ownership.modify.join(', ')}`)
  if (ownership.readOnly?.length > 0) lines.push(`- You may read but MUST NOT modify: ${ownership.readOnly.join(', ')}`)
  if (ownership.mustNotTouch?.length > 0) lines.push(`- You MUST NOT touch: ${ownership.mustNotTouch.join(', ')}`)
  if (lines.length === 0) return []
  lines.push('')
  lines.push(
    'Other agents are working on other parts of this repository at the same',
    'time. Writing outside your boundary will overwrite their work, so a change',
    'that leaves your boundary is a failed assignment even if it is correct.',
  )
  return lines
}

/** Whether a knowledge entry looks relevant to this task. */
function isRelevant(entry, task) {
  const files = task.contextRefs?.files ?? []
  const declared = new Set(task.contextRefs?.knowledge ?? [])
  if (declared.has(entry.key)) return true
  const tokens = new Set()
  for (const path of files) {
    for (const part of String(path).split(/[\\/]/)) {
      if (part.length > 2) tokens.add(part.toLowerCase())
    }
  }
  // NOTE: the entry's own tags must NOT enter `tokens`. Doing so made every
  // tagged entry "relevant to itself", which quietly turned the relevance filter
  // off and shipped the whole knowledge base in every pack.
  const haystack = `${entry.key} ${entry.tags.join(' ')} ${entry.paths.join(' ')}`.toLowerCase()
  for (const token of tokens) {
    if (token.length > 2 && haystack.includes(token)) return true
  }
  const objective = `${task.title} ${task.objective}`.toLowerCase()
  for (const tag of entry.tags ?? []) {
    const lowered = String(tag).toLowerCase()
    if (lowered.length > 3 && objective.includes(lowered)) return true
  }
  return false
}

/** Render one file excerpt with an explicit, honest truncation notice. */
function renderExcerpt(excerpt) {
  const header = excerpt.truncated
    ? `## ${excerpt.path} (truncated: kept ${excerpt.keptBytes} of ${excerpt.bytes} bytes)`
    : `## ${excerpt.path}`
  const note = excerpt.truncated
    ? '\n\n... [excerpt truncated. If you need the omitted region, name this file in decisionsNeeded and the delegating agent can supply it.]'
    : ''
  return `${header}\n\n\`\`\`\n${excerpt.text}\n\`\`\`${note}`
}

/** Render the verification + structured reporting contract. */
function renderReportingSection(task, role) {
  const verification = task.verification ?? {}
  const lines = ['# What you must report', '']
  const checks = [
    ...(verification.commands ?? []).map((entry) => `- run: ${entry}`),
    ...(verification.tests ?? []).map((entry) => `- test: ${entry}`),
    ...(verification.browserChecks ?? []).map((entry) => `- browser: ${entry}`),
  ]
  if (checks.length > 0) {
    lines.push('Required verification before you report completion:', '')
    lines.push(...checks)
    lines.push('')
  }
  lines.push(
    'Your FINAL message must be a JSON object matching this contract exactly —',
    'it is validated, and an invalid final message fails the assignment:',
    '',
    '```json',
    JSON.stringify(SCHEMA_HINT, null, 2),
    '```',
    '',
    'Fill it honestly:',
    '- `status: "completed"` only if the objective is actually met and the',
    '  verification above ran. Use `"partial"` when you advanced the work but did',
    '  not finish, and `"failed"` when the approach did not work.',
    '- `filesChanged` must list every path you created, modified or deleted.',
    '- `verificationEvidence` must contain the concrete observation that supports',
    '  each acceptance criterion — a command and its outcome, a test name and',
    '  result, a file and line you checked. An empty list on a `"completed"`',
    '  result will be rejected by the delegating agent.',
    '- `testsRun` reports what you ACTUALLY ran. `unknown` is an honest outcome;',
    '  a fabricated `passed` is not.',
    '- `assumptions`, `blockers` and `decisionsNeeded` are how you escalate. Use',
    '  them instead of inventing scope.',
    '- You cannot ask the user directly. If a human decision is required, return',
    '  `status: "needs-input"` with `question: { text, options }`.',
    '',
    `Report the role as: ${role.id}. Do not declare the OVERALL goal complete —`,
    'the delegating agent owns that judgement.',
  )
  return lines.join('\n')
}

/** Compact mirror of RESULT_SCHEMA used in the pack (kept honest by a test). */
const SCHEMA_HINT = Object.freeze({
  status: 'completed | partial | failed | needs-input',
  summary: 'one paragraph: what you did and what you found',
  filesChanged: [{ path: 'relative/or/absolute/path', action: 'created | modified | deleted' }],
  findings: [{ claim: 'what is true', evidence: 'how you verified it', path: 'optional', line: 'optional' }],
  testsRun: [{ command: 'exact command you ran', outcome: 'passed | failed | unknown', detail: 'output excerpt' }],
  verificationEvidence: ['concrete observation supporting an acceptance criterion'],
  errors: ['anything that went wrong internally'],
  blockers: ['anything that stops the work'],
  decisionsNeeded: ['what the delegating agent must decide or supply'],
  assumptions: ['what you had to assume'],
  question: { text: 'only when status is needs-input', options: ['optional choices'] },
  notes: 'anything worth recording that does not fit above',
})
