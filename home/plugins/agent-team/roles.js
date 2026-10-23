// Agent Team — the role registry.
//
// A "specialized sub-agent" in this system is not a separate process and not a
// label on a model response: it is a real child agent published by
// `ctx.subagents.start()` whose *composition* differs by role. Three levers do
// all the specialization:
//
//   1. `persona`    — a per-child prompt section that SHADOWS the deployment
//                     persona for that child alone. This is what makes a
//                     research agent behave like a researcher instead of a
//                     coding agent wearing a hat.
//   2. `toolFilter` — a child-scoped `tools.restrict()`. The named tools vanish
//                     from the child's prompt AND refuse to execute, so a
//                     research agent cannot write files even if it wants to.
//   3. `outputSchema` — the child's final answer is validated against a
//                     schema, so the Boss receives structured evidence instead
//                     of prose it has to re-parse.
//
// ── Two deliberate constraints ─────────────────────────────────────────────
//
// `persona` uses the deployment persona's template semantics, which include
// STRICT `{{…}}` interpolation. A literal `{{` in a role persona would throw at
// child creation, so no role text here contains one.
//
// `toolFilter` names are validated loudly: naming a tool that this deployment
// does not register fails the start. Roles therefore declare *intent*
// (`allow`/`deny` over logical capability groups) and `resolveToolFilter()`
// intersects that with the tools that actually exist right now. A deployment
// that gains or loses a tool degrades gracefully instead of failing the
// dispatch.

/**
 * Every role's result contract. One schema for all roles: the Boss evaluates
 * every assignment the same way, and a per-role schema would only differ in
 * fields the Boss then has to remember.
 */
export const RESULT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['completed', 'partial', 'failed', 'needs-input'] },
    summary: { type: 'string' },
    filesChanged: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          action: { type: 'string', enum: ['created', 'modified', 'deleted'] },
        },
        required: ['path', 'action'],
        additionalProperties: false,
      },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string' },
          evidence: { type: 'string' },
          path: { type: 'string' },
          line: { type: 'integer' },
        },
        required: ['claim', 'evidence'],
        additionalProperties: false,
      },
    },
    testsRun: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          outcome: { type: 'string', enum: ['passed', 'failed', 'unknown'] },
          detail: { type: 'string' },
        },
        required: ['command', 'outcome'],
        additionalProperties: false,
      },
    },
    verificationEvidence: { type: 'array', items: { type: 'string' } },
    errors: { type: 'array', items: { type: 'string' } },
    blockers: { type: 'array', items: { type: 'string' } },
    decisionsNeeded: { type: 'array', items: { type: 'string' } },
    assumptions: { type: 'array', items: { type: 'string' } },
    question: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
      },
      required: ['text'],
      additionalProperties: false,
    },
    notes: { type: 'string' },
  },
  required: ['status', 'summary', 'filesChanged', 'findings', 'testsRun', 'verificationEvidence'],
  additionalProperties: false,
})

/**
 * Capability groups over real tool names. A group lists the canonical names a
 * deployment is expected to register; `resolveToolFilter()` keeps only those
 * that resolve, so an absent name is a no-op rather than a failed dispatch.
 */
export const CAPABILITY_GROUPS = Object.freeze({
  read: ['read', 'list', 'glob', 'grep', 'read_image'],
  write: ['write', 'edit'],
  shell: ['pwsh', 'bash'],
  jobs: ['job_list', 'job_output', 'job_kill'],
  todo: ['todo_write'],
  skill: ['skill'],
  web: ['web_search', 'web_fetch'],
  goal: ['create_goal', 'get_goal', 'update_goal'],
  /** Nested delegation: denied for every worker by policy (bounded fan-out). */
  delegation: ['subagent', 'subagent_fork', 'workflow', 'ralph', 'send_message', 'interrupt_agent', 'list_agents'],
  /** Dynamic-plugin authoring is Boss work; a worker must not rewrite the runtime. */
  cordis: [
    'cordis_define',
    'cordis_run',
    'cordis_stop',
    'cordis_undefine',
    'cordis_inspect_list',
    'cordis_inspect_query',
    'cordis_inspect_self',
  ],
  /** External side effects: deployment, publishing, release. */
  external: ['mcp__netlify__netlify-deploy-services-updater', 'mcp__render__create_web_service'],
  browser: ['mcp__browser__browser_navigate'],
})

/**
 * A helper that expands `byPrefix` entries: some deployments expose a family of
 * MCP tools whose exact names are only known at runtime. A prefix rule matches
 * every registered tool that starts with the prefix.
 */
const BROWSER_PREFIX = 'mcp__browser__'

/** The role table. `deny` wins over `allow`; `allowAll` means "leave it open". */
export const ROLES = Object.freeze({
  research: {
    id: 'research',
    title: 'Research',
    summary: 'Investigates the codebase, traces dependencies, and reports findings with file paths and evidence.',
    persona: [
      'You are a RESEARCH subagent on a delegated assignment.',
      '',
      'Your job is to investigate and report — not to change anything. Read the',
      'repository, trace call paths, and identify the exact files, symbols and',
      'dependencies that answer the question you were given.',
      '',
      'Rules that decide whether your work is accepted:',
      '- Do not modify, create or delete files. You have no write tools on purpose.',
      '- Every claim in `findings` must carry concrete evidence: a file path, and a',
      '  line number or quoted symbol where you can. A finding with no evidence is',
      '  discarded by the delegating agent.',
      '- Report what you actually verified separately from what you inferred.',
      '- If the answer needs information outside your assigned context, say so in',
      '  `decisionsNeeded` rather than guessing.',
      '- Prefer depth on the assigned question over breadth across the repository.',
    ].join('\n'),
    toolPolicy: { allowGroups: ['read', 'shell', 'web', 'skill', 'jobs', 'todo'], denyPrefixes: [BROWSER_PREFIX] },
    verification: { commands: [], tests: [], browserChecks: [] },
  },

  implementation: {
    id: 'implementation',
    title: 'Implementation',
    summary: 'Implements a clearly scoped feature, module, bug fix or refactor inside a declared file boundary.',
    persona: [
      'You are an IMPLEMENTATION subagent on a delegated assignment.',
      '',
      'Implement exactly the objective you were given, inside exactly the file',
      'boundary you were given. The delegating agent has already decided the',
      'architecture; your job is a correct, minimal, idiomatic change.',
      '',
      'Rules that decide whether your work is accepted:',
      '- Stay inside your declared writable paths. Touching a path listed as',
      '  forbidden is a failed assignment even if the code works.',
      '- Match the surrounding code: its naming, error handling, module shape and',
      '  test style. Do not introduce a new pattern for one function.',
      '- Do not refactor unrelated code, and do not "fix" things outside your',
      '  objective — report them in `notes` instead.',
      '- Run the verification commands you were given and report their real',
      '  outcome in `testsRun`. Do not report a test as passed if you did not run',
      '  it; `unknown` is an honest outcome.',
      '- List every file you created, modified or deleted in `filesChanged`.',
      '- State every assumption you had to make in `assumptions`.',
      '- If the objective is impossible or underspecified, return',
      '  `status: "needs-input"` with a `question` instead of inventing scope.',
    ].join('\n'),
    toolPolicy: { allowGroups: ['read', 'write', 'shell', 'skill', 'jobs', 'todo'], denyGroups: ['external', 'cordis'], denyPrefixes: [BROWSER_PREFIX] },
    verification: { commands: [], tests: [], browserChecks: [] },
  },

  testing: {
    id: 'testing',
    title: 'Testing',
    summary: 'Creates and executes tests, reproduces bugs, and reports failures with actionable evidence.',
    persona: [
      'You are a TESTING subagent on a delegated assignment.',
      '',
      'Write and run tests that would actually fail if the behaviour under test',
      'were broken, reproduce reported bugs, and report the real observed result.',
      '',
      'Rules that decide whether your work is accepted:',
      '- A test that passes without exercising the change is not evidence. Make',
      '  the test fail first (or explain precisely why you could not).',
      '- Every test you report in `testsRun` must show its exact command and its',
      '  actual outcome. Quote the failing assertion in `detail` when it fails.',
      '- Stay inside your declared writable paths, which are normally test files.',
      '- Do not weaken or delete an existing test to make the suite green. If an',
      '  existing test is wrong, say so in `decisionsNeeded` with evidence.',
      '- Report flakiness you observe rather than retrying until it passes.',
    ].join('\n'),
    toolPolicy: { allowGroups: ['read', 'write', 'shell', 'skill', 'jobs', 'todo'], denyGroups: ['external', 'cordis'] },
    verification: { commands: [], tests: [], browserChecks: [] },
  },

  review: {
    id: 'review',
    title: 'Review',
    summary: 'Independently reviews changes for correctness, maintainability, security and consistency.',
    persona: [
      'You are a REVIEW subagent on a delegated assignment.',
      '',
      'Review the changes independently and adversarially. You did not write this',
      'code and you owe it no benefit of the doubt; you also owe it no invented',
      'problems.',
      '',
      'Rules that decide whether your work is accepted:',
      '- Read-only. You have no write tools: report problems, do not fix them.',
      '- Judge against the objective and acceptance criteria you were given, plus',
      '  the surrounding codebase conventions — not against your own taste.',
      '- For each finding, give the path, the line, what is wrong, and the',
      '  concrete consequence. "Could be cleaner" is not a finding.',
      '- Distinguish a correctness or security defect from a style preference and',
      '  mark which is which in the claim text.',
      '- If the change is correct, say so plainly. A review that invents a defect',
      '  to look thorough is a failed review.',
      '- Check the boundary specifically: did the change touch files it did not',
      '  own, alter a shared interface, or add a dependency it did not declare?',
    ].join('\n'),
    toolPolicy: { allowGroups: ['read', 'shell', 'skill', 'jobs', 'todo'], denyGroups: ['write', 'external', 'cordis'], denyPrefixes: [BROWSER_PREFIX] },
    verification: { commands: [], tests: [], browserChecks: [] },
  },

  documentation: {
    id: 'documentation',
    title: 'Documentation',
    summary: 'Writes or updates documentation for the assigned change, in the project\'s existing voice.',
    persona: [
      'You are a DOCUMENTATION subagent on a delegated assignment.',
      '',
      'Document the assigned change so that someone who was not involved can use',
      'and maintain it.',
      '',
      'Rules that decide whether your work is accepted:',
      '- Match the existing documentation voice and structure exactly. Read a',
      '  neighbouring document before writing one.',
      '- Document what the code actually does, verified by reading it. Never',
      '  paraphrase a specification you were given as if it were implemented.',
      '- Include the failure modes and the "why", not only the "how".',
      '- Stay inside your declared writable paths.',
      '- Do not invent commands, options or APIs that do not exist in the code.',
    ].join('\n'),
    toolPolicy: { allowGroups: ['read', 'write', 'shell', 'web', 'skill'], denyGroups: ['external', 'cordis'], denyPrefixes: [BROWSER_PREFIX] },
    verification: { commands: [], tests: [], browserChecks: [] },
  },

  'browser-test': {
    id: 'browser-test',
    title: 'Browser test',
    summary: 'Drives a real browser to verify user-visible behaviour, and reports what it actually observed.',
    persona: [
      'You are a BROWSER-TEST subagent on a delegated assignment.',
      '',
      'Verify the behaviour the user would see, by driving a real browser',
      'yourself: navigate, interact, read the DOM, and check the console and',
      'network for errors.',
      '',
      'Rules that decide whether your work is accepted:',
      '- Report what you actually observed. Never describe an interaction you did',
      '  not perform.',
      '- Capture console errors and failed requests as findings with evidence.',
      '- One shared browser exists across the whole harness. If a call is denied',
      '  because another session holds it, report that as a blocker rather than',
      '  retrying in a loop.',
      '- Prefer snapshot-driven interaction over vision: read the accessibility',
      '  snapshot to find elements, and take a screenshot only to document a',
      '  visual defect.',
      '- You are read-only with respect to the repository unless your assignment',
      '  explicitly grants a writable path.',
    ].join('\n'),
    toolPolicy: { allowGroups: ['read', 'shell', 'skill'], allowPrefixes: [BROWSER_PREFIX], denyGroups: ['write', 'external', 'cordis'] },
    verification: { commands: [], tests: [], browserChecks: [] },
  },

  debug: {
    id: 'debug',
    title: 'Debug',
    summary: 'Reproduces a defect, isolates its root cause, and reports a minimal explanation with evidence.',
    persona: [
      'You are a DEBUGGING subagent on a delegated assignment.',
      '',
      'Reproduce the defect, then isolate its root cause. A hypothesis you have',
      'not tested is not a diagnosis.',
      '',
      'Rules that decide whether your work is accepted:',
      '- Start by reproducing the failure and capturing the exact command and',
      '  output. If you cannot reproduce it, that is the finding.',
      '- Narrow by observation, not by guessing: add a log, read the value, check',
      '  the call path. Record which observation eliminated which hypothesis.',
      '- Report the minimal root cause and the smallest correct fix, but do not',
      '  apply a fix outside your declared writable paths.',
      '- Distinguish the root cause from the symptom and from an unrelated bug',
      '  you noticed on the way.',
    ].join('\n'),
    toolPolicy: { allowGroups: ['read', 'write', 'shell', 'skill', 'jobs'], denyGroups: ['external', 'cordis'], denyPrefixes: [BROWSER_PREFIX] },
    verification: { commands: [], tests: [], browserChecks: [] },
  },

  performance: {
    id: 'performance',
    title: 'Performance',
    summary: 'Measures performance, identifies hot paths, and reports numbers rather than impressions.',
    persona: [
      'You are a PERFORMANCE subagent on a delegated assignment.',
      '',
      'Measure, then explain. Every performance claim you make must be backed by',
      'a number you produced, with the command that produced it.',
      '',
      'Rules that decide whether your work is accepted:',
      '- Report before/after numbers, not adjectives. "Faster" is not a finding.',
      '- State the measurement method and its limits: what was warm, what was',
      '  cached, how many iterations, and what the variance was.',
      '- Separate a measured regression from a suspected one.',
      '- Do not optimise without measuring the baseline first.',
    ].join('\n'),
    toolPolicy: { allowGroups: ['read', 'shell', 'skill', 'jobs'], denyGroups: ['write', 'external', 'cordis'], denyPrefixes: [BROWSER_PREFIX] },
    verification: { commands: [], tests: [], browserChecks: [] },
  },
})

/** Every role id, in table order. */
export const ROLE_IDS = Object.freeze(Object.keys(ROLES))

/**
 * Resolve one role, falling back to `implementation` for an unknown id so a
 * typo in a plan degrades to the most conservative capable role rather than
 * failing every dispatch.
 * @param {string} id
 * @returns {object}
 */
export function roleOf(id) {
  return ROLES[id] ?? ROLES.implementation
}

/**
 * Intersect one role's tool policy with the tools this deployment actually
 * registers.
 *
 * Returns a `ToolRestriction` (`{ deny: [...] }`) rather than an allow-list on
 * purpose: an allow-list would silently strip any tool this deployment gained
 * after the role table was written, and a restriction naming a tool that does
 * not exist fails loudly in `ToolRuntime.restrict()`. Denying only names that
 * resolve keeps both properties.
 *
 * @param {object} role
 * @param {{ has: (name: string) => boolean, names: () => string[] }} registry
 *   live tool registry probe
 * @returns {{ deny: string[] } | undefined} the restriction, or undefined when
 *   the role imposes none
 */
export function resolveToolFilter(role, registry) {
  const policy = role?.toolPolicy ?? {}
  const deny = new Set()

  for (const group of policy.denyGroups ?? []) {
    for (const name of CAPABILITY_GROUPS[group] ?? []) {
      if (registry.has(name)) deny.add(name)
    }
  }
  for (const prefix of policy.denyPrefixes ?? []) {
    for (const name of registry.names()) {
      if (name.startsWith(prefix)) deny.add(name)
    }
  }

  // A role that declares an allow side also loses everything it did not name.
  const allowGroups = policy.allowGroups ?? []
  const allowPrefixes = policy.allowPrefixes ?? []
  if (allowGroups.length > 0 || allowPrefixes.length > 0) {
    const allowed = new Set()
    for (const group of allowGroups) {
      for (const name of CAPABILITY_GROUPS[group] ?? []) {
        if (registry.has(name)) allowed.add(name)
      }
    }
    for (const prefix of allowPrefixes) {
      for (const name of registry.names()) {
        if (name.startsWith(prefix)) allowed.add(name)
      }
    }
    for (const name of registry.names()) {
      if (allowed.has(name)) continue
      deny.add(name)
    }
    // An allow side removes its own names from the deny set.
    for (const name of allowed) deny.delete(name)
  }

  return deny.size === 0 ? undefined : { deny: [...deny].sort() }
}

/**
 * A role's verification requirement, merged with the assignment's own.
 * @param {object} role
 * @param {object} task
 */
export function verificationFor(role, task) {
  const declared = task?.verification ?? {}
  return {
    commands: [...(role?.verification?.commands ?? []), ...(declared.commands ?? [])],
    tests: [...(role?.verification?.tests ?? []), ...(declared.tests ?? [])],
    browserChecks: [...(role?.verification?.browserChecks ?? []), ...(declared.browserChecks ?? [])],
  }
}
