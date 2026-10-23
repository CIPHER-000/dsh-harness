// Agent Team — the Cordis host plugin.
//
// ── The one architectural fact this plugin rests on ───────────────────────
// THE MAIN CHAT IS THE BOSS AGENT. A new chat in the Web GUI is a new top-level
// Agent with its own session, its own tool catalog and its own model. This
// plugin never creates a second chat and never becomes an interface of its own:
// it registers tools into the global tool layer, so every agent that has them
// composed IS the Boss Agent for its own session, and it keys all state by that
// session's id.
//
// ── Plane ─────────────────────────────────────────────────────────────────
// HOST plane, mounted from the home patch layer (`~/.dsh/cordis.patch.yml`),
// exactly like `browser-lease` and `credential-broker`. It must be: `subagents`,
// `agents`, `sessions`, `tools`, `fs` and `webServer` are all host services, and
// an agent-preset `isolate` realm would hide every one of them.
//
// This row publishes NO service. The engine lives in this module's scope and its
// state lives in one JSON document per session, so there is no process-global
// service name to collide with and no second mount to break.
//
// ── Reused seams (nothing is reinvented) ──────────────────────────────────
//   ctx.subagents.start   a REAL child agent in its own session, with per-child
//                         persona, tool restriction, and enforced output schema
//   ctx.agents            the live Boss Agent, which is the delegation authority
//   ctx.tools             the catalog this plugin contributes to, and the
//                         `tools/pre-execute` gate that stops destructive shell
//   ctx.fs                reading the context pack's source excerpts
//   ctx.webServer         the existing HTTP server (no second server is started)
//   Agent.followup/steer  delivery of a settlement notice into the Boss's own
//                         turn stream — the same channel the harness uses
//   fs/git (read-only)    observed changes, diffs, and the pre-existing baseline
//
// ── Model Experience ──────────────────────────────────────────────────────
// Seven tool schemas plus ONE protocol briefing, delivered as deferred context
// only when `team_plan` is first called. A chat that never orchestrates pays
// nothing; a subagent never sees any of it, because the briefing rides the Boss's
// own session rather than the system prompt.

import {
  PHASES,
  STATES,
  cancelTask,
  completionReadiness,
  createOrchestration,
  failCriterion,
  matchesAny,
  planTasks,
  pushLog,
  putKnowledge,
  refreshReadiness,
  reviseTask,
  requireTask,
  selectKnowledge,
  summarise,
  verifyCriterion,
} from './graph.js'
import { DispatchError, TaskEngine, collectOverlaps } from './engine.js'
import { OrchestrationStore } from './store.js'
import { buildContextPack } from './context.js'
import {
  RESULT_SCHEMA,
  ROLE_IDS,
  resolveToolFilter,
  roleOf,
} from './roles.js'
import { isDestructiveShell, snapshotScope, summariseChanges } from './workspace.js'
import { baselineOf, boundedDiff, headCommit, isGitRepo, statusChanges, subtractBaseline } from './git.js'

export const name = 'agent-team'

// Every one of these is a host-plane service this plugin cannot work without.
// `tools` is hard because registration happens in `apply`; `subagents` and
// `agents` because a dispatch needs both; `sessions` so state can be flushed
// with the session. Optional services (`fs`, `webServer`) are read with
// `ctx.get` so an incompletely composed deployment degrades instead of failing
// to activate.
export const inject = ['tools', 'agents', 'subagents', 'sessions']

/** Defaults. A small, focused team is the default on purpose. */
const DEFAULTS = {
  /** Provider name from `ctx.subagents` used for every worker. */
  provider: 'spawn',
  /** Absolute delegation-depth cap for a worker (Boss is depth 0). */
  maxDepth: 1,
  /** Maximum workers executing at the same moment. */
  maxConcurrent: 3,
  /** Maximum tasks one orchestration may hold. */
  maxTasks: 24,
  /** Attempts per task (first try plus retries). */
  maxAttempts: 2,
  /** Total dispatches per orchestration. */
  maxDispatches: 48,
  /** Consecutive no-evidence results before the task is escalated. */
  noProgressLimit: 2,
  /** Wall-clock ceiling for one worker, in milliseconds (0 disables). */
  taskTimeoutMs: 30 * 60_000,
  /** Context-pack byte caps. */
  contextTotalSourceBytes: 24_000,
  contextPerFileBytes: 8_000,
  /** Stop a worker that tries to discard uncommitted work. */
  guardDestructiveShell: true,
  /** Where per-session orchestration documents live, relative to DSH_HOME. */
  storageSubdir: 'storages/agent-team',
  /** Whether the dashboard HTTP routes are registered. */
  dashboard: true,
}

/** Section name used in the protocol briefing's notice source. */
const NOTICE_PLUGIN = 'agent-team'

/** Monotonic counter so two notices in the same millisecond stay distinct. */
let noticeSeq = 0

/** Bound a one-line account the way the harness bounds a `notice` summary. */
function boundSummary(text, max = 120) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Build one plugin-sourced user message.
 *
 * Delivered through `Agent.followup()` / `steer()` / `inject()`, so it is a
 * durable, replayable part of the Boss's own session log — not an out-of-band
 * poke. The `notice` form is what makes the transcript collapse it to one line.
 * @param {string} text
 * @param {{ form?: string, summary?: string }} [options]
 */
export function makeNotice(text, options = {}) {
  noticeSeq += 1
  const id = `msg-at-${Date.now().toString(36)}-${noticeSeq.toString(36)}`
  const source =
    options.form === undefined || options.form === 'notice'
      ? { kind: 'plugin', plugin: NOTICE_PLUGIN, form: 'notice', summary: boundSummary(options.summary ?? text) }
      : { kind: 'plugin', plugin: NOTICE_PLUGIN, form: options.form }
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: String(text) }],
    source,
  }
}

/** One text content block. */
function text(value) {
  return [{ type: 'text', text: String(value) }]
}

/** A permissive object output schema; the renderer carries the real projection. */
const OPEN_OBJECT = { type: 'object', additionalProperties: true }

/**
 * The plugin body.
 * @param {any} ctx
 * @param {Record<string, unknown>} config
 */
export function apply(ctx, config) {
  const options = { ...DEFAULTS, ...(config ?? {}) }
  const logger = ctx.logger ?? { info() {}, warn() {}, error() {} }
  const agents = ctx.agents
  const subagents = ctx.subagents
  const sessions = ctx.sessions
  const tools = ctx.tools
  const fsService = ctx.get('fs')
  const webServer = ctx.get('webServer')

  const home = process.env.DSH_HOME ?? `${process.env.USERPROFILE ?? process.env.HOME ?? '.'}\\.dsh`
  const root = resolveStorageRoot(home, options.storageSubdir)
  const store = new OrchestrationStore({ root, logger })

  /** Live dashboard subscribers, keyed by session id. */
  const subscribers = new Map()
  /** Recent dashboard events per session, so a late joiner is not blind. */
  const eventRing = new Map()
  /** Git baselines, so a user's own uncommitted work is never blamed on a worker. */
  const baselines = new Map()
  /** Whether the missing-cwd fallback has already been reported. */
  let cwdFallbackWarned = false

  const runtime = {
    roleFor: (roleId) => roleOf(roleId),
    decisionsFor,
    buildPack,
    snapshotScope: snapshotFor,
    startSubagent,
    notifyLead,
    describeSettlement,
    describeIdle,
    emit,
  }
  const engine = new TaskEngine({ store, runtime, logger })

  logger.info(
    '[agent-team] active — provider %s, maxConcurrent %s, storage %s, dashboard %s',
    options.provider,
    options.maxConcurrent,
    root,
    webServer === undefined ? 'unavailable' : 'on /api/agent-team/*',
  )

  // ── filesystem + git adapters ────────────────────────────────────────────

  /**
   * The Boss session's working directory.
   *
   * `Session` exposes `header`, NOT `meta`. Reading `session.meta.cwd` and then
   * `session.cwd` both came back undefined and silently fell through to the
   * server process's own cwd — which for `dsh web` is wherever the server was
   * launched, not the workspace. Every scope snapshot and every source excerpt
   * then resolved against the wrong directory, and the symptom was "no changes
   * observed" / "context could not be supplied" rather than an error.
   *
   * The fallback stays (a session without a cwd is legitimate) but it now says so
   * once per process instead of failing silently.
   */
  function cwdFor(sessionId) {
    const agent = agents.get(sessionId)
    const cwd = agent?.session?.header?.cwd
    if (typeof cwd === 'string' && cwd.length > 0) return cwd
    if (cwdFallbackWarned === false) {
      cwdFallbackWarned = true
      logger.warn(
        '[agent-team] session %s exposes no header.cwd; falling back to the process cwd (%s). ' +
          'File observation and source excerpts resolve against the wrong directory when those differ.',
        sessionId,
        process.cwd(),
      )
    }
    return process.cwd()
  }

  function makeFsAdapter(cwd) {
    if (fsService === undefined) return undefined
    const resolve = async (path) => fsService.resolve(path, { cwd })
    return {
      cwd,
      async listDir(path) {
        const target = await resolve(path)
        const entries = await fsService.listDir(target)
        return entries.map((entry) => ({
          name: entry.name,
          isDirectory: entry.type === 'directory',
          isFile: entry.type === 'file',
        }))
      },
      async stat(path) {
        const target = await resolve(path)
        const info = await fsService.stat(target)
        if (info === undefined) return undefined
        return { size: info.size ?? 0, token: tokenOf(info) }
      },
      async readText(path) {
        const target = await resolve(path)
        const info = await fsService.stat(target)
        if (info !== undefined && info.type !== 'file') return undefined
        return fsService.readText(target)
      },
    }
  }

  /** A stable comparison token for one file's current content. */
  function tokenOf(info) {
    try {
      const serialised = JSON.stringify(info?.version)
      return serialised === undefined ? String(info?.size ?? '') : serialised
    } catch {
      return String(info?.size ?? '')
    }
  }

  // ── runtime capabilities the engine calls ────────────────────────────────

  /**
   * Snapshot a task's declared writable scope, so what it changes is observable.
   *
   * The working directory is the BOSS SESSION's, not this process's: for
   * `dsh web` the process cwd is wherever the server was launched, while a
   * worker's shell runs in the session workspace. Using the process cwd made
   * every declared scope read as "not found", so freshly created files were
   * reported as unconfirmed claims and the boundary check had nothing to compare.
   */
  async function snapshotFor(orchestration, task, signal) {
    const writable = [...(task.ownership?.create ?? []), ...(task.ownership?.modify ?? [])]
    if (writable.length === 0) return new Map()
    const adapter = makeFsAdapter(cwdFor(orchestration.sessionId))
    if (adapter === undefined) return new Map()
    return snapshotScope(adapter, writable, { signal })
  }

  /** Build the bounded context pack for one assignment. */
  async function buildPack({ orchestration, task, role, decisions, signal }) {
    const adapter = makeFsAdapter(cwdFor(orchestration.sessionId))
    return buildContextPack({
      orchestration,
      task,
      role,
      decisions,
      signal,
      options: {
        limits: {
          totalSourceBytes: options.contextTotalSourceBytes,
          perFileBytes: options.contextPerFileBytes,
        },
      },
      readFile: adapter === undefined ? undefined : (path) => adapter.readText(path).catch(() => undefined),
      toolSurface: toolSurfaceFor(role),
    })
  }

  /** The tools a worker in this role will actually see. */
  function toolSurfaceFor(role) {
    try {
      const all = tools.schemas()
      const names = all.map((schema) => schema.name)
      const filter = resolveToolFilter(role, registryProbe())
      if (filter === undefined) return names.sort()
      const denied = new Set(filter.deny ?? [])
      return names.filter((name) => !denied.has(name)).sort()
    } catch (error) {
      logger.warn('[agent-team] cannot compute the tool surface: %s', error?.message ?? String(error))
      return []
    }
  }

  /** A cheap view of the live tool registry. */
  function registryProbe() {
    return {
      names: () => tools.schemas().map((schema) => schema.name),
      has: (toolName) => tools.get(toolName) !== undefined,
    }
  }

  /**
   * Decisions the Boss has already made that this task depends on. Derived from
   * the accepted results of its prerequisites — never from the Boss transcript.
   */
  function decisionsFor(orchestration, task) {
    const decisions = []
    for (const dependencyId of task.dependsOn) {
      const dependency = orchestration.tasks.find((entry) => entry.id === dependencyId)
      if (dependency === undefined || dependency.result === null) continue
      const summary = String(dependency.result.summary ?? '').slice(0, 400)
      decisions.push({ text: `Task ${dependency.id} ("${dependency.title}") ${dependency.status}: ${summary}` })
      for (const finding of dependency.result.findings.slice(0, 2)) {
        decisions.push({ text: `Established by ${dependency.id}: ${finding.claim} (${finding.evidence})` })
      }
    }
    return decisions.slice(0, 8)
  }

  /** Start one real child agent for one task. */
  async function startSubagent({ orchestration, task, role, prompt, signal }) {
    const parent = agents.get(orchestration.sessionId)
    if (parent === undefined) {
      throw new DispatchError(
        'no-parent',
        `the Boss session ${orchestration.sessionId} is not live, so no subagent can be spawned for it`,
      )
    }
    const providerName = String(options.provider)
    if (subagents.getProvider(providerName) === undefined) {
      throw new DispatchError(
        'no-provider',
        `the '${providerName}' subagent provider is not registered in this deployment ` +
          `(available: ${subagents.list().join(', ') || 'none'})`,
      )
    }
    const filter = resolveToolFilter(role, registryProbe())
    const request = {
      label: `${task.role}: ${task.title}`.slice(0, 120),
      prompt: [{ type: 'text', text: prompt }],
      parent,
      signal,
      outputSchema: RESULT_SCHEMA,
      maxDepth: Number(options.maxDepth),
      persona: role.persona,
    }
    if (filter !== undefined) request.toolFilter = filter
    if (options.childProvider !== undefined || options.childModel !== undefined) {
      request.agentOptions = {
        ...(options.childProvider === undefined ? {} : { provider: String(options.childProvider) }),
        ...(options.childModel === undefined ? {} : { model: String(options.childModel) }),
      }
    }
    const budget = orchestration.budget
    const timeoutMs = Number(options.taskTimeoutMs)
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      // The worker inherits our signal; add our own wall clock on top of it.
      request.signal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    }
    if (!Number.isFinite(budget.maxConcurrent)) budget.maxConcurrent = DEFAULTS.maxConcurrent
    return subagents.start(providerName, request)
  }

  /**
   * Deliver one notice into the Boss's own turn stream.
   *
   * Running → `steer` (lands at the nearest step boundary, so several settling
   * workers cost one step rather than one turn each). Idle and actionable →
   * `followup` (wakes a new turn). Idle and merely informational → `inject`
   * (queued, no model call spent).
   */
  function notifyLead(orchestration, message, { wake = false, taskId = null } = {}) {
    if (typeof message !== 'string' || message.trim() === '') return
    const agent = agents.get(orchestration.sessionId)
    if (agent === undefined) {
      logger.warn('[agent-team] cannot notify session %s: it is not live', orchestration.sessionId)
      return
    }
    const notice = makeNotice(message, { summary: message })
    try {
      if (agent.status === 'running') {
        agent.steer(notice)
        return
      }
      if (wake) agent.followup(notice)
      else agent.inject(notice)
    } catch (error) {
      logger.warn('[agent-team] cannot deliver a notice to %s: %s', orchestration.sessionId, error?.message ?? String(error))
    }
    void taskId
  }

  /** The text of a single settled task's notice. */
  function describeSettlement({ orchestration, task, structured, violations, reconciliation, observedChanges }) {
    const lines = [
      `[agent-team] Task ${task.id} ("${task.title}", role ${task.role}) settled: ${task.status}.`,
      '',
      `Reported status: ${structured.status}`,
      `Summary: ${String(structured.summary ?? '').slice(0, 600)}`,
    ]
    if (observedChanges.length > 0) {
      lines.push('', 'Observed changes in its declared scope:', summariseChanges(observedChanges, 12))
    }
    if (structured.filesChanged.length > 0) {
      lines.push('', 'Reported changes:', summariseChanges(structured.filesChanged, 12))
    }
    if (violations.length > 0) {
      lines.push(
        '',
        `BOUNDARY VIOLATION — it changed paths it did not own: ${violations.map((entry) => entry.path).join(', ')}`,
        'Inspect those changes before integrating anything.',
      )
    }
    if (reconciliation.unreported.length > 0) {
      lines.push(
        '',
        `UNREPORTED CHANGES: ${reconciliation.unreported.map((entry) => entry.path).join(', ')}`,
      )
    }
    if (reconciliation.phantom.length > 0) {
      lines.push(
        '',
        `UNCONFIRMED CLAIMS: it listed changes to files that did not change: ${reconciliation.phantom
          .map((entry) => entry.path)
          .join(', ')}`,
      )
    }
    if (structured.testsRun.length > 0) {
      lines.push('', 'Tests it ran:')
      for (const test of structured.testsRun.slice(0, 8)) {
        lines.push(`  ${test.outcome}: ${test.command}${test.detail ? ` — ${String(test.detail).slice(0, 160)}` : ''}`)
      }
    }
    if (structured.verificationEvidence.length > 0) {
      lines.push('', 'Evidence it offered:')
      for (const item of structured.verificationEvidence.slice(0, 8)) lines.push(`  - ${String(item).slice(0, 240)}`)
    }
    if (structured.errors.length > 0) lines.push('', `Errors: ${structured.errors.slice(0, 4).join('; ')}`)
    if (structured.blockers.length > 0) lines.push('', `Blockers: ${structured.blockers.slice(0, 4).join('; ')}`)
    if (structured.decisionsNeeded.length > 0) {
      lines.push('', `Needs your decision: ${structured.decisionsNeeded.slice(0, 4).join('; ')}`)
    }
    if (structured.question !== null && structured.question !== undefined) {
      lines.push(
        '',
        `IT ASKED A QUESTION: ${structured.question.text}`,
        'Answer it and re-dispatch with team_control action "answer", or ask the user and record the answer.',
      )
    }
    const running = engine.runningOf(orchestration.sessionId)
    lines.push(
      '',
      running.length === 0
        ? 'No worker is running now. Call team_state, then team_review to accept or reject what was produced.'
        : `${running.length} other worker(s) still running: ${running.map((entry) => entry.taskId).join(', ')}`,
    )
    lines.push(
      'A subagent reporting completion is NOT evidence. Accept the task only with evidence you can name.',
    )
    return lines.join('\n')
  }

  /** The text of the "nothing is running" notice. */
  function describeIdle({ orchestration, active, readiness, overlaps }) {
    const lines = ['[agent-team] The dispatch queue is empty.']
    if (active.length > 0) {
      lines.push('', 'Still not settled:')
      for (const task of active) lines.push(`  ${task.id} — ${task.status} — ${task.title}`)
    }
    if (overlaps.length > 0) {
      lines.push('', 'OBSERVED EDIT OVERLAPS (a real conflict, not a plan prediction):')
      for (const overlap of overlaps) {
        lines.push(`  ${overlap.path} was changed by ${overlap.tasks.join(' and ')}`)
      }
      lines.push('Resolve these before declaring the work integrated.')
    }
    if (readiness.complete) {
      lines.push('', 'Every task is settled and every acceptance criterion carries evidence.')
      lines.push('Run the final verification yourself before reporting completion to the user.')
    } else {
      lines.push('', 'Outstanding before this can be reported complete:')
      for (const reason of readiness.reasons.slice(0, 10)) lines.push(`  - ${reason}`)
    }
    return lines.join('\n')
  }

  /** Publish one dashboard event, and keep a bounded ring for late joiners. */
  function emit(event) {
    const sessionId = event?.sessionId
    if (typeof sessionId !== 'string') return
    const ring = eventRing.get(sessionId) ?? []
    ring.push({ at: Date.now(), ...event })
    if (ring.length > 200) ring.splice(0, ring.length - 200)
    eventRing.set(sessionId, ring)
    const listeners = subscribers.get(sessionId)
    if (listeners === undefined) return
    const payload = `data: ${JSON.stringify({ at: Date.now(), ...event })}\n\n`
    for (const res of listeners) {
      try {
        res.write(payload)
      } catch {
        listeners.delete(res)
      }
    }
  }

  // ── orchestration access ─────────────────────────────────────────────────

  /** The live Boss Agent behind one tool call, or a precise refusal. */
  function leadOf(exec) {
    const agent = exec?.agent
    if (agent === undefined || agent === null) {
      throw new DispatchError(
        'no-agent',
        'the agent-team tools only work inside a live agent session; this call had no caller agent',
      )
    }
    return agent
  }

  /** Load (or create) the orchestration for one Boss session. */
  function orchestrationFor(agent) {
    const sessionId = String(agent.id)
    const existing = store.load(sessionId)
    if (existing !== undefined && existing !== null) return existing
    const fresh = createOrchestration({
      sessionId,
      goal: '',
      budget: {
        maxConcurrent: Number(options.maxConcurrent),
        maxTasks: Number(options.maxTasks),
        maxAttempts: Number(options.maxAttempts),
        maxDispatches: Number(options.maxDispatches),
        noProgressLimit: Number(options.noProgressLimit),
      },
    })
    store.save(fresh)
    return fresh
  }

  /** Record the git baseline for a session exactly once. */
  function ensureBaseline(sessionId, cwd) {
    if (baselines.has(sessionId)) return baselines.get(sessionId)
    const status = statusChanges(cwd)
    const entry = {
      at: Date.now(),
      repo: status.available,
      head: status.available ? headCommit(cwd) : undefined,
      baseline: status.available ? baselineOf(status.changes) : [],
      paths: status.available ? status.changes.map((change) => change.path) : [],
    }
    baselines.set(sessionId, entry)
    return entry
  }

  // ── tool registration ────────────────────────────────────────────────────

  /** Register one tool under this plugin's effect scope. */
  function registerTool(definition) {
    ctx.effect(() => tools.register(definition), `agent-team:${definition.name}`)
  }

  registerTool(teamPlanTool())
  registerTool(teamStateTool())
  registerTool(teamDispatchTool())
  registerTool(teamReviewTool())
  registerTool(teamIntegrateTool())
  registerTool(teamKnowledgeTool())
  registerTool(teamControlTool())

  // ── tool implementations ─────────────────────────────────────────────────

  function teamPlanTool() {
    return {
      name: 'team_plan',
      description:
        'Create or replace the task graph for the current goal and hand coordination to the agent-team engine. ' +
        'Call this ONCE the project has been inspected and the decomposition is decided: it records the canonical ' +
        'goal, the acceptance criteria that will decide whether the goal is met, the ordered tasks with their ' +
        'dependencies, each task\'s role and file ownership, and the project knowledge every worker may need. ' +
        'Tasks declare file ownership so two workers can never be given the same writable path at the same time; ' +
        'a plan with overlapping ownership or a dependency cycle is rejected rather than repaired. ' +
        'Do NOT use this for a small task you should simply do yourself — a plan that spawns a team for a ' +
        'one-file change is worse than doing the change. ' +
        'After planning, call team_dispatch to start the ready tasks.',
      parameters: {
        type: 'object',
        properties: {
          goal: {
            type: 'string',
            description: 'One paragraph: what the user asked for, in their terms, including what "done" looks like.',
          },
          acceptanceCriteria: {
            type: 'array',
            description:
              'The criteria that will decide whether the overall goal is met. Each must be verifiable by an ' +
              'observation you can name. Plain strings are fine.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                text: { type: 'string' },
              },
              required: ['text'],
              additionalProperties: false,
            },
          },
          tasks: {
            type: 'array',
            description: 'The work units. Keep the team small: independent, genuinely separable work only.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Short stable id, e.g. "api", "ui", "tests".' },
                title: { type: 'string' },
                objective: { type: 'string', description: 'What this worker must achieve, precisely.' },
                role: {
                  type: 'string',
                  enum: ROLE_IDS,
                  description: 'Which specialist performs it.',
                },
                dependsOn: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Task ids that must be COMPLETED before this one may start.',
                },
                acceptance: { type: 'array', items: { type: 'string' } },
                contextRefs: {
                  type: 'object',
                  properties: {
                    files: {
                      type: 'array',
                      items: { type: 'string' },
                      description: 'Files whose contents the worker needs, read fresh at dispatch time.',
                    },
                    knowledge: {
                      type: 'array',
                      items: { type: 'string' },
                      description: 'Knowledge keys from team_knowledge this task needs.',
                    },
                    notes: { type: 'string' },
                  },
                  additionalProperties: false,
                },
                ownership: {
                  type: 'object',
                  properties: {
                    create: { type: 'array', items: { type: 'string' }, description: 'Globs this task may create.' },
                    modify: { type: 'array', items: { type: 'string' }, description: 'Globs this task may modify.' },
                    readOnly: { type: 'array', items: { type: 'string' } },
                    mustNotTouch: {
                      type: 'array',
                      items: { type: 'string' },
                      description: 'Globs this task must not touch even if adjacent to its work.',
                    },
                  },
                  additionalProperties: false,
                },
                verification: {
                  type: 'object',
                  properties: {
                    commands: { type: 'array', items: { type: 'string' } },
                    tests: { type: 'array', items: { type: 'string' } },
                    browserChecks: { type: 'array', items: { type: 'string' } },
                  },
                  additionalProperties: false,
                },
                maxAttempts: { type: 'integer' },
                parallelGroup: { type: 'string' },
              },
              required: ['id', 'title', 'objective', 'role'],
              additionalProperties: false,
            },
          },
          knowledge: {
            type: 'array',
            description:
              'Structured project knowledge workers will receive when relevant: architecture facts, conventions, ' +
              'constraints, decisions. Tag an entry "constraint", "requirement" or "security" to have it included ' +
              'in EVERY assignment in full.',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                body: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                paths: { type: 'array', items: { type: 'string' } },
              },
              required: ['key', 'body'],
              additionalProperties: false,
            },
          },
          budget: {
            type: 'object',
            properties: {
              maxConcurrent: { type: 'integer' },
              maxTasks: { type: 'integer' },
              maxAttempts: { type: 'integer' },
              maxDispatches: { type: 'integer' },
              noProgressLimit: { type: 'integer' },
              tokenBudget: { type: 'integer' },
            },
            additionalProperties: false,
          },
        },
        required: ['goal', 'tasks'],
        additionalProperties: false,
      },
      output: {
        schema: OPEN_OBJECT,
        render(_args, value) {
          const lines = [`Plan recorded for session ${value.sessionId}.`, '', `Goal: ${value.goal}`, '']
          lines.push(`Tasks (${value.tasks.length}):`)
          for (const task of value.tasks) {
            const deps = task.dependsOn.length === 0 ? '' : ` after ${task.dependsOn.join(', ')}`
            const own = [
              ...task.ownership.create.map((glob) => `+${glob}`),
              ...task.ownership.modify.map((glob) => `~${glob}`),
            ]
            lines.push(
              `  ${task.id.padEnd(14)} ${task.status.padEnd(9)} ${task.role.padEnd(15)}${task.title}${deps}` +
                (own.length > 0 ? `\n${' '.repeat(22)}owns: ${own.join(' ')}` : ''),
            )
          }
          if (value.criteria.length > 0) {
            lines.push('', 'Acceptance criteria (all must be verified with evidence):')
            for (const criterion of value.criteria) lines.push(`  ${criterion.id}: ${criterion.text}`)
          }
          lines.push('', `Ready now: ${value.ready.join(', ') || '(nothing — check the dependencies)'}`)
          if (value.ownershipConflicts.length > 0) {
            lines.push('', 'PLAN OWNERSHIP WARNINGS (reported, not fatal):')
            for (const conflict of value.ownershipConflicts) {
              lines.push(`  ${conflict.tasks.join(' vs ')} — ${conflict.paths.join(' vs ')}`)
            }
            lines.push(
              'These tasks will not run at the same time. That is safe but slower; tighten the scopes if the',
              'overlap was not intended.',
            )
          }
          lines.push('', 'Next: call team_dispatch to start the ready tasks.')
          return text(lines.join('\n'))
        },
      },
      async execute(args, exec) {
        const agent = leadOf(exec)
        const orchestration = orchestrationFor(agent)
        const cwd = cwdFor(agent.id)
        ensureBaseline(String(agent.id), cwd)

        orchestration.goal = String(args.goal ?? '')
        if (args.budget !== undefined && args.budget !== null) {
          Object.assign(orchestration.budget, args.budget)
        }
        if (Array.isArray(args.acceptanceCriteria)) {
          const created = createOrchestration({
            sessionId: orchestration.sessionId,
            goal: orchestration.goal,
            acceptanceCriteria: args.acceptanceCriteria,
          })
          orchestration.acceptanceCriteria = created.acceptanceCriteria
        }
        for (const entry of args.knowledge ?? []) putKnowledge(orchestration, entry)

        const { tasks, conflicts } = planTasks(
          orchestration,
          (args.tasks ?? []).map((task) => ({ ...task, verification: task.verification ?? {} })),
        )

        // The protocol briefing rides the Boss's own session and only appears the
        // first time a plan is created, so a chat that never orchestrates pays
        // nothing and no worker ever sees it.
        if (orchestration.log.filter((entry) => entry.kind === 'briefed').length === 0) {
          pushLog(orchestration, { kind: 'briefed', note: 'protocol briefing delivered' })
          exec.deferContext(makeNotice(PROTOCOL_BRIEFING, { form: 'notice', summary: 'Agent Team protocol briefing' }))
        }

        store.save(orchestration, { immediate: true })
        emit({ type: 'plan', sessionId: orchestration.sessionId, tasks: tasks.length, conflicts: conflicts.length })
        return {
          sessionId: orchestration.sessionId,
          goal: orchestration.goal,
          tasks: tasks.map(publicTask),
          criteria: orchestration.acceptanceCriteria.map((entry) => ({ id: entry.id, text: entry.text })),
          ready: tasks.filter((task) => task.status === STATES.ready).map((task) => task.id),
          ownershipConflicts: conflicts,
          usage: orchestration.usage,
          budget: orchestration.budget,
        }
      },
    }
  }

  function teamStateTool() {
    return {
      name: 'team_state',
      description:
        'Read the canonical orchestration state for this session: phase, every task with its status and role, ' +
        'the dependency structure, acceptance criteria and whether each is verified, unresolved conflicts, ' +
        'budget usage, and any pending user question. ' +
        'Call this before deciding the next step, after a worker settles, and before claiming anything to the user. ' +
        'This is the authoritative state — it is derived from what the engine actually did, not from what an agent ' +
        'reported.',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Return one task in full, including its complete result.' },
          includeLog: { type: 'boolean', description: 'Include the recent orchestration log.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: OPEN_OBJECT,
        render(_args, value) {
          if (value.task !== undefined) {
            const task = value.task
            const lines = [
              `Task ${task.id} — ${task.status} — ${task.role}`,
              task.title,
              '',
              task.objective,
              '',
              `Depends on: ${task.dependsOn.join(', ') || '(nothing)'}`,
              `Attempts: ${task.attempt}/${task.maxAttempts}`,
              `Subagent: ${task.subagentId ?? '(not started)'}`,
            ]
            if (task.acceptance.length > 0) {
              lines.push('', 'Acceptance:')
              for (const item of task.acceptance) lines.push(`  - ${item}`)
            }
            if (task.result !== null) {
              lines.push('', `Reported status: ${task.result.status}`, task.result.summary)
              if (task.result.filesChanged.length > 0) {
                lines.push('', 'Changes:', summariseChanges(task.result.filesChanged, 20))
              }
              if (task.result.verificationEvidence.length > 0) {
                lines.push('', 'Evidence:')
                for (const item of task.result.verificationEvidence) lines.push(`  - ${String(item).slice(0, 240)}`)
              }
              if (task.result.errors.length > 0) lines.push('', `Errors: ${task.result.errors.join('; ')}`)
              if (task.result.blockers.length > 0) lines.push('', `Blockers: ${task.result.blockers.join('; ')}`)
              if (task.result.decisionsNeeded.length > 0) {
                lines.push('', `Decisions needed: ${task.result.decisionsNeeded.join('; ')}`)
              }
            }
            if (task.lastError !== null) lines.push('', `Last error: ${task.lastError}`)
            return text(lines.join('\n'))
          }
          const lines = [`Orchestration for session ${value.sessionId} — phase: ${value.phase}`, '']
          lines.push(value.goal === '' ? '(no goal recorded yet)' : value.goal, '')
          lines.push('Tasks:')
          if (value.tasks.length === 0) lines.push('  (none — call team_plan)')
          for (const task of value.tasks) {
            const deps = task.dependsOn.length === 0 ? '' : ` after ${task.dependsOn.join(', ')}`
            lines.push(`  ${task.id.padEnd(14)} ${task.status.padEnd(15)} ${task.role.padEnd(15)}${task.title}${deps}`)
            if (task.lastError !== null) lines.push(`  ${' '.repeat(14)} last error: ${task.lastError}`)
          }
          if (value.criteria.length > 0) {
            lines.push('', 'Acceptance criteria:')
            for (const criterion of value.criteria) {
              lines.push(`  [${criterion.status === 'verified' ? 'x' : ' '}] ${criterion.id}: ${criterion.text}`)
              if (criterion.evidence !== null && criterion.evidence !== undefined) {
                lines.push(`        evidence: ${String(criterion.evidence).slice(0, 200)}`)
              }
            }
          }
          if (value.conflicts.length > 0) {
            lines.push('', 'UNRESOLVED CONFLICTS:')
            for (const conflict of value.conflicts) {
              lines.push(`  ${conflict.kind}: ${conflict.tasks.join(' vs ')} on ${conflict.paths.join(' vs ')}`)
            }
          }
          if (value.running.length > 0) {
            lines.push('', `Running now: ${value.running.map((entry) => entry.taskId).join(', ')}`)
          }
          if (value.pendingQuestion !== null) {
            lines.push('', `WAITING FOR THE USER: ${value.pendingQuestion.question}`)
          }
          lines.push(
            '',
            `Budget: ${value.usage.dispatches}/${value.budget.maxDispatches} dispatches, ` +
              `max ${value.budget.maxConcurrent} concurrent`,
          )
          lines.push(
            value.complete
              ? 'Readiness: EVERY task is settled and EVERY criterion is verified.'
              : 'Readiness: NOT complete — outstanding:',
          )
          if (!value.complete) for (const reason of value.blockers) lines.push(`  - ${reason}`)
          if (Array.isArray(value.log) && value.log.length > 0) {
            lines.push('', 'Recent log:')
            for (const entry of value.log.slice(-15)) {
              lines.push(`  ${new Date(entry.at).toISOString().slice(11, 19)} ${entry.kind}${entry.taskId ? ` ${entry.taskId}` : ''}${entry.note ? ` — ${entry.note}` : ''}`)
            }
          }
          return text(lines.join('\n'))
        },
      },
      execute(args, exec) {
        const agent = leadOf(exec)
        const orchestration = orchestrationFor(agent)
        if (typeof args.taskId === 'string') {
          const task = requireTask(orchestration, args.taskId)
          return Promise.resolve({
            sessionId: orchestration.sessionId,
            phase: orchestration.phase,
            task: publicTaskDetail(task),
          })
        }
        const summary = summarise(orchestration)
        return Promise.resolve({
          ...summary,
          phase: orchestration.phase,
          tasks: orchestration.tasks.map(publicTask),
          running: engine.runningOf(orchestration.sessionId),
          stopped: engine.isStopped(orchestration.sessionId),
          log: args.includeLog === true ? orchestration.log.slice(-40) : [],
        })
      },
    }
  }

  function teamDispatchTool() {
    return {
      name: 'team_dispatch',
      description:
        'Start the ready tasks with real sub-agents. Each one gets its own session and a bounded, task-specific ' +
        'context pack — its objective, the relevant knowledge and files, your decisions, its file boundary and the ' +
        'structured result contract it must return. It never receives this conversation. ' +
        'Only tasks whose prerequisites are COMPLETED start, only up to the concurrency limit, and never two tasks ' +
        'whose writable file scopes overlap, so independent work runs in parallel and dependent work waits. ' +
        'This call returns as soon as the queue is filled; each worker reports back into this conversation when it ' +
        'settles. Set wait:true only when your very next action depends on the results.',
      parameters: {
        type: 'object',
        properties: {
          wait: {
            type: 'boolean',
            description:
              'Block until every started worker settles, then return the results. Defaults to false: workers run ' +
              'in the background and report back.',
          },
          maxStart: { type: 'integer', description: 'Start at most this many tasks in this call.' },
          timeoutMs: { type: 'integer', description: 'With wait:true, give up waiting after this many milliseconds.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: OPEN_OBJECT,
        render(_args, value) {
          const lines = []
          if (value.started.length === 0) {
            lines.push('No task was started.')
          } else {
            lines.push(`Started ${value.started.length} worker(s):`)
            for (const entry of value.started) {
              lines.push(`  ${entry.taskId} (${entry.role}, attempt ${entry.attempt}) — ${entry.title}`)
            }
          }
          if (value.waiting.length > 0) {
            lines.push('', 'Not started:')
            for (const entry of value.waiting) lines.push(`  ${entry.taskId} — ${entry.reason}`)
          }
          for (const note of value.notes ?? []) lines.push('', note)
          if (value.started.length > 0) {
            lines.push(
              '',
              'Each worker reports back into this conversation when it settles. Do something useful meanwhile, or',
              'wait for the notice. Do not declare the goal complete until every acceptance criterion is verified.',
            )
          }
          if (value.results !== undefined && value.results.length > 0) {
            lines.push('', 'Settled during this call:')
            for (const entry of value.results) {
              lines.push(`  ${entry.taskId} — ${entry.status}`)
            }
            lines.push('', 'Evaluate them with team_review; a worker claiming completion is not evidence.')
          }
          return text(lines.join('\n'))
        },
      },
      async execute(args, exec) {
        const agent = leadOf(exec)
        const orchestration = orchestrationFor(agent)
        const cwd = cwdFor(agent.id)
        ensureBaseline(String(agent.id), cwd)
        const dispatched = await engine.dispatch(orchestration, {
          maxStart: Number.isSafeInteger(args.maxStart) ? args.maxStart : undefined,
        })
        const value = {
          sessionId: orchestration.sessionId,
          started: dispatched.started,
          waiting: dispatched.waiting,
          notes: dispatched.notes,
        }
        if (args.wait === true && dispatched.started.length > 0) {
          const waitMs = Number.isSafeInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : Number(options.taskTimeoutMs)
          try {
            await engine.idle(orchestration.sessionId, waitMs)
          } catch (error) {
            value.notes = [...(value.notes ?? []), error?.message ?? String(error)]
          }
          refreshAfterSettle(orchestration)
          value.results = fetchedResults(orchestration, dispatched.started)
          value.state = summarise(orchestration)
        }
        store.save(orchestration)
        return value
      },
    }
  }

  function teamReviewTool() {
    return {
      name: 'team_review',
      description:
        'Record your judgement on work a worker returned, and verify acceptance criteria. ' +
        'A task that is awaiting review only becomes COMPLETED through this tool, and acceptance REQUIRES at least ' +
        'one evidence item you name — a subagent saying it finished never counts. ' +
        'Use decision "reject" to send work back with a reason (it will be re-dispatched if attempts remain), and ' +
        '"retry" to re-dispatch without claiming anything. ' +
        'Also use this to mark acceptance criteria verified (with the observation that proves them) or failed. ' +
        'Never mark a criterion verified on the strength of a worker\'s claim alone: run the check yourself or point ' +
        'at output you have seen.',
      parameters: {
        type: 'object',
        properties: {
          decisions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                taskId: { type: 'string' },
                decision: { type: 'string', enum: ['accept', 'reject', 'retry'] },
                evidence: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Required for accept: what you observed that proves the task met its criteria.',
                },
                reason: { type: 'string', description: 'Required for reject: what is wrong and what to change.' },
              },
              required: ['taskId', 'decision'],
              additionalProperties: false,
            },
          },
          criteria: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                status: { type: 'string', enum: ['verified', 'failed'] },
                evidence: { type: 'string' },
              },
              required: ['id', 'status', 'evidence'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: OPEN_OBJECT,
        render(_args, value) {
          const lines = []
          for (const entry of value.decisions) {
            lines.push(`${entry.taskId}: ${entry.decision} -> ${entry.status}${entry.note ? ` (${entry.note})` : ''}`)
          }
          for (const entry of value.criteria) {
            lines.push(`criterion ${entry.id}: ${entry.status}`)
          }
          if (value.decisions.length === 0 && value.criteria.length === 0) {
            lines.push('Nothing was recorded: pass decisions and/or criteria.')
          }
          lines.push('')
          lines.push(value.complete ? 'Everything is verified and settled.' : 'Still outstanding:')
          if (!value.complete) for (const reason of value.blockers) lines.push(`  - ${reason}`)
          if (value.readyToDispatch.length > 0) {
            lines.push('', `Unlocked and ready: ${value.readyToDispatch.join(', ')} — call team_dispatch.`)
          }
          if (value.errors.length > 0) {
            lines.push('', 'Rejected requests:')
            for (const error of value.errors) lines.push(`  ${error}`)
          }
          return text(lines.join('\n'))
        },
      },
      async execute(args, exec) {
        const agent = leadOf(exec)
        const orchestration = orchestrationFor(agent)
        const decisions = []
        const criteria = []
        const errors = []
        for (const entry of args.decisions ?? []) {
          try {
            const task = requireTask(orchestration, entry.taskId)
            if (entry.decision === 'accept') {
              engine.accept(orchestration, entry.taskId, { satisfied: true, evidence: entry.evidence ?? [] })
              decisions.push({ taskId: entry.taskId, decision: 'accept', status: task.status })
            } else if (entry.decision === 'reject') {
              cancelPendingReview(orchestration, task)
              task.lastError = String(entry.reason ?? 'rejected by the orchestrator with no reason given')
              reviseTask(orchestration, task.id, { objective: task.objective })
              decisions.push({ taskId: entry.taskId, decision: 'reject', status: task.status, note: task.lastError })
            } else {
              cancelPendingReview(orchestration, task)
              reviseTask(orchestration, task.id, { objective: task.objective })
              decisions.push({ taskId: entry.taskId, decision: 'retry', status: task.status })
            }
          } catch (error) {
            errors.push(`${entry.taskId}: ${error?.message ?? String(error)}`)
          }
        }
        for (const entry of args.criteria ?? []) {
          try {
            if (entry.status === 'verified') verifyCriterion(orchestration, entry.id, entry.evidence)
            else failCriterion(orchestration, entry.id, entry.evidence)
            criteria.push({ id: entry.id, status: entry.status })
          } catch (error) {
            errors.push(`criterion ${entry.id}: ${error?.message ?? String(error)}`)
          }
        }
        refreshAfterSettle(orchestration)
        store.save(orchestration, { immediate: true })
        emit({ type: 'review', sessionId: orchestration.sessionId, decisions, criteria })
        const readiness = completionReadiness(orchestration)
        return {
          sessionId: orchestration.sessionId,
          decisions,
          criteria,
          errors,
          complete: readiness.complete,
          blockers: readiness.reasons,
          readyToDispatch: orchestration.tasks
            .filter((task) => task.status === STATES.ready)
            .map((task) => task.id),
        }
      },
    }
  }

  function teamIntegrateTool() {
    return {
      name: 'team_integrate',
      description:
        'Inspect the actual state of the working tree across the whole team, for integration. ' +
        'Reports, from real observations rather than agent claims: every file changed since the orchestration ' +
        'began (with the pre-existing uncommitted work subtracted, so your own edits are never blamed on a ' +
        'worker), which files more than one worker changed, any change that fell outside a worker\'s declared ' +
        'scope, and a bounded diff. ' +
        'Call this before declaring the work integrated, and again after resolving a conflict. ' +
        'This tool never modifies, reverts or cleans anything.',
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Restrict the diff to these paths. Defaults to everything the workers changed.',
          },
          diff: { type: 'boolean', description: 'Include a bounded unified diff. Defaults to true.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: OPEN_OBJECT,
        render(_args, value) {
          const lines = [`Working tree integration report for session ${value.sessionId}`, '']
          lines.push(value.gitAvailable ? `Baseline: ${value.head ?? '(no commit)'}` : 'git is unavailable here; reporting what workers declared and observed.')
          if (value.preExisting.length > 0) {
            lines.push('', `Pre-existing uncommitted work (${value.preExisting.length}, untouched by this orchestration):`)
            for (const path of value.preExisting.slice(0, 12)) lines.push(`  ${path}`)
            if (value.preExisting.length > 12) lines.push(`  ... and ${value.preExisting.length - 12} more`)
          }
          lines.push('', `Changes since the orchestration began (${value.changes.length}):`)
          if (value.changes.length === 0) lines.push('  (none observed)')
          else lines.push(summariseChanges(value.changes, 60))
          if (value.overlaps.length > 0) {
            lines.push('', 'CONFLICTS — changed by more than one worker:')
            for (const overlap of value.overlaps) {
              lines.push(`  ${overlap.path} — ${overlap.tasks.join(' and ')}`)
            }
            lines.push('', 'Resolve these yourself, or dispatch a focused correction task. Do not discard either change.')
          } else {
            lines.push('', 'No overlapping edits were observed.')
          }
          if (value.boundaryViolations.length > 0) {
            lines.push('', 'CHANGES OUTSIDE A WORKER\'S DECLARED SCOPE:')
            for (const violation of value.boundaryViolations) {
              lines.push(`  ${violation.taskId}: ${violation.path}`)
            }
          }
          if (value.unreported.length > 0) {
            lines.push('', 'Changed but not reported by any worker:')
            for (const entry of value.unreported.slice(0, 20)) lines.push(`  ${entry}`)
          }
          if (typeof value.diff === 'string' && value.diff.length > 0) {
            lines.push('', 'Diff:', '```diff', value.diff, '```')
          }
          lines.push('', 'Next: run the project\'s own checks, then verify the acceptance criteria with team_review.')
          return text(lines.join('\n'))
        },
      },
      execute(args, exec) {
        const agent = leadOf(exec)
        const orchestration = orchestrationFor(agent)
        const cwd = cwdFor(agent.id)
        const baseline = ensureBaseline(String(agent.id), cwd)
        const status = statusChanges(cwd)
        // Without git there is still real evidence — what the workers observed and
        // reported changing. Reporting "0 changes" because a repository happens not
        // to be a git work tree would be a false all-clear on the one report that
        // decides whether the work is integrated.
        const reportedByWorkers = []
        for (const task of orchestration.tasks) {
          for (const entry of task.result?.filesChanged ?? []) {
            if (!reportedByWorkers.some((existing) => existing.path === entry.path)) reportedByWorkers.push(entry)
          }
        }
        const { changes: gitChanges, ambiguous } = subtractBaseline(baseline.paths ?? [], status.changes)
        const changes = status.available ? gitChanges : reportedByWorkers
        const overlaps = collectOverlaps(orchestration)
        const boundaryViolations = []
        for (const task of orchestration.tasks) {
          if (task.result === null) continue
          for (const entry of task.result.filesChanged) {
            const writable = [...(task.ownership?.create ?? []), ...(task.ownership?.modify ?? [])]
            if (writable.length === 0) continue
            if (!matchesAnyGlob(entry.path, writable)) {
              boundaryViolations.push({ taskId: task.id, path: entry.path })
            }
          }
        }
        const reported = new Set()
        for (const task of orchestration.tasks) {
          for (const entry of task.result?.filesChanged ?? []) reported.add(entry.path)
        }
        const unreported = changes.map((entry) => entry.path).filter((path) => !reported.has(path))
        const paths = args.paths ?? changes.map((entry) => entry.path)
        return Promise.resolve({
          sessionId: orchestration.sessionId,
          gitAvailable: status.available,
          head: baseline.head ?? null,
          preExisting: ambiguous.map((entry) => entry.path),
          changes,
          overlaps,
          boundaryViolations,
          unreported,
          diff: args.diff === false ? '' : isGitRepo(cwd) ? boundedDiff(cwd, Array.isArray(paths) ? paths.slice(0, 80) : []) : '',
        })
      },
    }
  }

  function teamKnowledgeTool() {
    return {
      name: 'team_knowledge',
      description:
        'Read and write the structured project knowledge base for this session. This is how you keep the ' +
        'authoritative understanding of the project WITHOUT holding every file in your context: store the ' +
        'architecture facts, conventions, constraints and decisions once, and tag them so the right entries are ' +
        'handed to the right worker automatically. ' +
        'Entries tagged "requirement", "constraint", "security", "decision" or "architecture" are included in EVERY ' +
        'assignment, in full — use those for anything a worker must never violate. ' +
        'Use "get" to retrieve relevant entries instead of pasting documentation into your own context.',
      parameters: {
        type: 'object',
        properties: {
          put: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                body: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                paths: { type: 'array', items: { type: 'string' } },
              },
              required: ['key', 'body'],
              additionalProperties: false,
            },
          },
          get: {
            type: 'array',
            description: 'Retrieve entries. Omit everything to list the keys only.',
            items: {
              type: 'object',
              properties: {
                keys: { type: 'array', items: { type: 'string' } },
                files: { type: 'array', items: { type: 'string' } },
                limit: { type: 'integer' },
              },
              additionalProperties: false,
            },
          },
          list: { type: 'boolean', description: 'List every key with its tags.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: OPEN_OBJECT,
        render(_args, value) {
          const lines = []
          if (value.stored.length > 0) {
            lines.push(`Stored ${value.stored.length} entr${value.stored.length === 1 ? 'y' : 'ies'}: ${value.stored.join(', ')}`)
          }
          if (value.keys !== undefined && value.keys.length > 0) {
            lines.push('', 'Known keys:')
            for (const entry of value.keys) {
              lines.push(`  ${entry.key}${entry.tags.length > 0 ? ` [${entry.tags.join(', ')}]` : ''}`)
            }
          } else if (value.keys !== undefined) {
            lines.push('(the knowledge base is empty)')
          }
          for (const entry of value.retrieved) {
            lines.push('', `## ${entry.key}${entry.tags.length > 0 ? ` [${entry.tags.join(', ')}]` : ''}`, entry.body)
          }
          return text(lines.join('\n'))
        },
      },
      execute(args, exec) {
        const agent = leadOf(exec)
        const orchestration = orchestrationFor(agent)
        const stored = []
        for (const entry of args.put ?? []) {
          const saved = putKnowledge(orchestration, entry)
          stored.push(saved.key)
        }
        const wantsList = args.list === true || (args.get === undefined && stored.length === 0)
        const retrieved = []
        for (const query of args.get ?? []) {
          const keys = selectKnowledge(orchestration, {
            knowledge: query.keys ?? [],
            files: query.files ?? [],
            limit: Number.isSafeInteger(query.limit) ? query.limit : 8,
          })
          for (const entry of keys) {
            if (retrieved.some((existing) => existing.key === entry.key)) continue
            retrieved.push({ key: entry.key, body: entry.body, tags: entry.tags })
          }
        }
        if (stored.length > 0) store.save(orchestration, { immediate: true })
        // `keys` must never be `undefined`: the output contract is validated as
        // lossless JSON, and an absent-in-spirit key that is present-as-undefined
        // fails that validation outright, so the whole call reports an error even
        // though the writes above succeeded.
        return Promise.resolve({
          stored,
          retrieved,
          keys: wantsList
            ? orchestration.knowledge.map((entry) => ({ key: entry.key, tags: entry.tags }))
            : [],
        })
      },
    }
  }

  function teamControlTool() {
    return {
      name: 'team_control',
      description:
        'Control the orchestration itself: cancel one delegated task, stop the whole orchestration, resume a stopped ' +
        'one, answer a question a worker escalated, or reset this session\'s orchestration state. ' +
        'Cancelling a task aborts and disposes its running sub-agent and prevents any further scheduled work for it; ' +
        'stopping aborts every running worker and blocks new dispatches until you resume. ' +
        'A worker cannot ask the user directly: when it needs a human decision it returns status needs-input, and ' +
        'you must ask the user yourself and then record the answer here with action "answer". ' +
        'Prefer announcing a stop or cancel to the user before doing it.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['cancel-task', 'stop', 'resume', 'answer', 'reset'],
          },
          taskId: { type: 'string', description: 'Required for cancel-task.' },
          reason: { type: 'string' },
          answer: {
            type: 'string',
            description: 'For "answer": the user\'s decision, which is recorded as a binding constraint for the task.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: OPEN_OBJECT,
        render(_args, value) {
          const lines = [value.detail]
          if (value.affected.length > 0) lines.push('', `Affected: ${value.affected.join(', ')}`)
          if (value.next !== undefined) lines.push('', value.next)
          return text(lines.join('\n'))
        },
      },
      async execute(args, exec) {
        const agent = leadOf(exec)
        const orchestration = orchestrationFor(agent)
        const reason = typeof args.reason === 'string' ? args.reason : undefined
        if (args.action === 'cancel-task') {
          if (typeof args.taskId !== 'string') {
            throw new DispatchError('invalid-request', 'cancel-task needs a taskId')
          }
          await engine.cancel(orchestration, args.taskId, reason ?? 'cancelled by the orchestrator')
          return {
            action: args.action,
            detail: `Cancelled task ${args.taskId}. Any scheduled work for it will not run.`,
            affected: [args.taskId],
            next: 'Call team_state, then team_dispatch for anything still ready.',
          }
        }
        if (args.action === 'stop') {
          const affected = await engine.cancelAll(orchestration, reason ?? 'stopped by the orchestrator')
          return {
            action: args.action,
            detail: 'Stopped the orchestration and aborted every running worker. State is preserved.',
            affected,
            next: 'Tell the user what was stopped. Use action "resume" to allow dispatch again.',
          }
        }
        if (args.action === 'resume') {
          engine.resume(orchestration.sessionId)
          orchestration.phase = PHASES.running
          store.save(orchestration, { immediate: true })
          const ready = orchestration.tasks.filter((task) => task.status === STATES.ready).map((task) => task.id)
          return {
            action: args.action,
            detail: 'Dispatch is allowed again.',
            affected: ready,
            next: ready.length > 0 ? `Ready now: ${ready.join(', ')} — call team_dispatch.` : 'Nothing is ready; re-plan or review.',
          }
        }
        if (args.action === 'answer') {
          const question = orchestration.pendingQuestion
          if (question === null) {
            throw new DispatchError('no-question', 'there is no pending question to answer')
          }
          const answer = String(args.answer ?? '')
          if (answer.trim() === '') {
            throw new DispatchError('invalid-request', 'answer needs the decision text')
          }
          putKnowledge(orchestration, {
            key: `answer-${question.taskId}-${Date.now().toString(36)}`,
            body: `The user was asked: "${question.question}"\nThey answered: ${answer}`,
            tags: ['decision', 'user-answer'],
          })
          orchestration.pendingQuestion = null
          orchestration.phase = PHASES.running
          const task = orchestration.tasks.find((entry) => entry.id === question.taskId)
          if (task !== undefined) {
            task.pendingQuestion = null
            reviseTask(orchestration, task.id, {
              objective: `${task.objective}\n\nThe user was asked and answered: ${answer}`,
            })
          }
          store.save(orchestration, { immediate: true })
          return {
            action: args.action,
            detail: 'Recorded the answer as a binding decision and re-armed the task.',
            affected: [question.taskId],
            next: 'Call team_dispatch to resume.',
          }
        }
        // reset
        store.remove(orchestration.sessionId)
        engine.resume(orchestration.sessionId)
        baselines.delete(orchestration.sessionId)
        const fresh = createOrchestration({ sessionId: orchestration.sessionId, goal: '' })
        store.save(fresh, { immediate: true })
        emit({ type: 'reset', sessionId: orchestration.sessionId })
        return {
          action: 'reset',
          detail: 'Cleared this session\'s orchestration state. Working-tree files were NOT touched.',
          affected: [],
          next: 'Call team_plan to start again.',
        }
      },
    }
  }

  // ── helpers used by the tools ────────────────────────────────────────────

  /** Project one task onto its model-facing shape. */
  function publicTask(task) {
    return {
      id: task.id,
      title: task.title,
      role: task.role,
      status: task.status,
      dependsOn: [...task.dependsOn],
      attempt: task.attempt,
      maxAttempts: task.maxAttempts,
      acceptance: [...task.acceptance],
      ownership: {
        create: [...(task.ownership.create ?? [])],
        modify: [...(task.ownership.modify ?? [])],
      },
      lastError: task.lastError,
      subagentId: task.assignedSubagentId,
    }
  }

  /** Project one task with its complete result. */
  function publicTaskDetail(task) {
    return {
      ...publicTask(task),
      objective: task.objective,
      result: task.result,
      verification: task.verification,
      contextRefs: task.contextRefs,
      pendingQuestion: task.pendingQuestion,
    }
  }

  /** Move an awaiting-review task back to a dispatchable state. */
  function cancelPendingReview(orchestration, task) {
    if (task.status !== STATES.awaitingReview) return
    // awaiting-review -> running is legal; running -> ready follows immediately.
    task.status = STATES.running
    task.status = STATES.ready
    refreshAfterSettle(orchestration)
  }

  /** Recompute derived states after a Boss decision. */
  function refreshAfterSettle(orchestration) {
    try {
      refreshReadiness(orchestration)
    } catch (error) {
      logger.warn('[agent-team] cannot refresh readiness: %s', error?.message ?? String(error))
    }
  }

  /** The settled results for a set of task ids. */
  function fetchedResults(orchestration, started) {
    const ids = new Set(started.map((entry) => entry.taskId))
    return orchestration.tasks
      .filter((task) => ids.has(task.id))
      .map((task) => ({
        taskId: task.id,
        title: task.title,
        status: task.status,
        resultStatus: task.result?.status ?? null,
        summary: task.result?.summary ?? null,
        evidence: task.result?.verificationEvidence ?? [],
      }))
  }

  /** Glob matching, through the graph module's implementation. */
  function matchesAnyGlob(path, globs) {
    return matchesAny(path, globs)
  }

  // ── destructive-shell guard ──────────────────────────────────────────────

  if (options.guardDestructiveShell === true) {
    ctx.effect(
      () =>
        ctx.on('tools/pre-execute', async (exec, next) => {
          const toolName = String(exec?.name ?? '')
          if (toolName !== 'pwsh' && toolName !== 'bash') return next()
          const command = String(exec?.arguments?.command ?? '')
          const verdict = isDestructiveShell(command)
          if (!verdict.destructive) return next()
          // Only refuse this for agents this orchestration is driving: the user's
          // own top-level agent keeps every power the harness gave it.
          const agentId = String(exec?.agent?.id ?? '')
          if (agentId === '') return next()
          const owns = [...(store.cache.keys() ?? [])].some((sessionId) =>
            orchestrationHasChild(store.load(sessionId), agentId),
          )
          if (!owns) return next()
          logger.warn('[agent-team] denied a destructive command from a delegated worker: %s', verdict.verb)
          return {
            kind: 'deny',
            reason:
              `Refusing a delegated worker's "${verdict.verb}" (${verdict.reason}). ` +
              'A subagent must never discard or rewrite work it does not own — the working tree may hold the ' +
              "user's own uncommitted changes. Report the situation to the delegating agent instead; it owns " +
              'resolution and integration.',
          }
        }),
      'agent-team:destructive-shell-guard',
    )
  }

  /** Whether one orchestration published the given agent id as a worker. */
  function orchestrationHasChild(orchestration, agentId) {
    if (orchestration === null || orchestration === undefined) return false
    return (orchestration.tasks ?? []).some((task) => task.assignedSubagentId === agentId)
  }

  // ── dashboard HTTP routes ────────────────────────────────────────────────

  /**
   * Register the three dashboard routes on whichever context owns `webServer`.
   *
   * This is a function rather than inline code because of a bug found on a real
   * cold boot: the original version read `ctx.get('webServer')` ONCE during
   * `apply` and skipped registration when it was undefined. On a warm HMR insert
   * the service always existed, so it worked; on a cold boot this row activated
   * before the `webserver` row, every tool registered normally, and all three
   * routes silently 404'd. Reading a service once at apply time is a race
   * whenever the row is not a hard dependency — the reactive `ctx.inject` below
   * is the fix.
   * @param {any} host - a context in which `webServer` resolves.
   */
  function registerDashboardRoutes(host) {
    host.effect(
      () =>
        host.webServer.register({
          kind: 'exact',
          path: '/api/agent-team/state',
          handler: (req, res) => {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const sessionId = url.searchParams.get('sessionId') ?? ''
            const orchestration = sessionId === '' ? null : store.load(sessionId)
            if (orchestration === null || orchestration === undefined) {
              sendJson(res, 200, { sessionId, exists: false, tasks: [], criteria: [], running: [] })
              return
            }
            sendJson(res, 200, dashboardPayload(orchestration))
          },
        }),
      'agent-team:dashboard-state',
    )

    host.effect(
      () =>
        host.webServer.register({
          kind: 'exact',
          path: '/api/agent-team/events',
          handler: (req, res) => {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const sessionId = url.searchParams.get('sessionId') ?? ''
            if (sessionId === '') {
              sendJson(res, 400, { error: 'sessionId is required' })
              return
            }
            res.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache, no-transform',
              connection: 'keep-alive',
              'x-accel-buffering': 'no',
            })
            res.write(': connected\n\n')
            const ring = eventRing.get(sessionId) ?? []
            for (const event of ring.slice(-40)) res.write(`data: ${JSON.stringify(event)}\n\n`)
            let listeners = subscribers.get(sessionId)
            if (listeners === undefined) {
              listeners = new Set()
              subscribers.set(sessionId, listeners)
            }
            listeners.add(res)
            const heartbeat = setInterval(() => {
              try {
                res.write(': keep-alive\n\n')
              } catch {
                clearInterval(heartbeat)
              }
            }, 20_000)
            if (typeof heartbeat.unref === 'function') heartbeat.unref()
            const close = () => {
              clearInterval(heartbeat)
              listeners.delete(res)
            }
            req.on('close', close)
            req.on('error', close)
          },
        }),
      'agent-team:dashboard-events',
    )

    host.effect(
      () =>
        host.webServer.register({
          kind: 'exact',
          path: '/api/agent-team/command',
          handler: async (req, res) => {
            if (req.method !== 'POST') {
              sendJson(res, 405, { error: 'POST required' })
              return
            }
            // A custom header is a cheap same-origin guard: a cross-site form post
            // cannot set one, and this route can cancel real work.
            if (req.headers['x-agent-team'] === undefined) {
              sendJson(res, 403, { error: 'missing x-agent-team header' })
              return
            }
            let body
            try {
              body = await readJsonBody(req)
            } catch (error) {
              sendJson(res, 400, { error: error?.message ?? 'invalid body' })
              return
            }
            const sessionId = String(body?.sessionId ?? '')
            const orchestration = sessionId === '' ? null : store.load(sessionId)
            if (orchestration === null || orchestration === undefined) {
              sendJson(res, 404, { error: 'no orchestration for that session' })
              return
            }
            try {
              if (body.action === 'cancel-task') {
                await engine.cancel(orchestration, String(body.taskId), String(body.reason ?? 'cancelled from the dashboard'))
                sendJson(res, 200, dashboardPayload(orchestration))
                return
              }
              if (body.action === 'stop') {
                await engine.cancelAll(orchestration, String(body.reason ?? 'stopped from the dashboard'))
                sendJson(res, 200, dashboardPayload(orchestration))
                return
              }
              if (body.action === 'resume') {
                engine.resume(orchestration.sessionId)
                orchestration.phase = PHASES.running
                store.save(orchestration, { immediate: true })
                sendJson(res, 200, dashboardPayload(orchestration))
                return
              }
              if (body.action === 'reset') {
                // Clears this session's orchestration state, including the live
                // in-memory copy. Working-tree files are never touched.
                await engine.cancelAll(orchestration, 'reset from the dashboard').catch(() => {})
                store.remove(orchestration.sessionId)
                engine.resume(orchestration.sessionId)
                baselines.delete(orchestration.sessionId)
                emit({ type: 'reset', sessionId: orchestration.sessionId })
                sendJson(res, 200, {
                  sessionId: orchestration.sessionId,
                  exists: false,
                  tasks: [],
                  criteria: [],
                  running: [],
                })
                return
              }
              sendJson(res, 400, { error: `unknown action ${String(body.action)}` })
            } catch (error) {
              sendJson(res, 400, { error: error?.message ?? String(error) })
            }
          },
        }),
      'agent-team:dashboard-command',
    )
  }

  if (options.dashboard === true) {
    // ALWAYS through `ctx.inject`, never the plugin's own context: `host.webServer`
    // is a declared-service property read, and Cordis throws for a service this
    // plugin does not inject. The "fast path when it already exists" form failed
    // the whole apply() on a warm reload — tools worked, routes 404'd — and the
    // injected context is correct in both orderings, so there is no fast path.
    ctx.inject(['webServer'], (host) => registerDashboardRoutes(host))
  }

  /** The JSON the dashboard renders. */
  function dashboardPayload(orchestration) {
    const summary = summarise(orchestration)
    return {
      sessionId: orchestration.sessionId,
      exists: true,
      goal: orchestration.goal,
      phase: orchestration.phase,
      stopped: engine.isStopped(orchestration.sessionId),
      tasks: orchestration.tasks.map((task) => ({
        ...publicTask(task),
        startedAt: task.startedAt,
        settledAt: task.settledAt,
        reportStatus: task.result?.status ?? null,
        summary: task.result?.summary ?? null,
        filesChanged: task.result?.filesChanged ?? [],
        testsRun: task.result?.testsRun ?? [],
        evidence: task.result?.verificationEvidence ?? [],
        errors: task.result?.errors ?? [],
        blockers: task.result?.blockers ?? [],
        ownership: task.ownership,
        contextRefs: task.contextRefs,
      })),
      criteria: orchestration.acceptanceCriteria,
      conflicts: orchestration.conflicts,
      running: engine.runningOf(orchestration.sessionId),
      pendingQuestion: orchestration.pendingQuestion,
      usage: summary.usage,
      budget: summary.budget,
      complete: summary.complete,
      blockers: summary.blockers,
      log: orchestration.log.slice(-60),
      knowledgeKeys: orchestration.knowledge.map((entry) => ({ key: entry.key, tags: entry.tags })),
    }
  }

  /** Feed live tool activity into the dashboard so "what is it reading" is real. */
  ctx.effect(
    () =>
      ctx.on('tools/pre-execute', async (exec, next) => {
        // This listener must never alter an unrelated call: it observes only.
        try {
          const agentId = String(exec?.agent?.id ?? '')
          if (agentId !== '') {
            for (const [sessionId, orchestration] of store.cache) {
              const task = orchestration.tasks.find((entry) => entry.assignedSubagentId === agentId)
              if (task === undefined) continue
              if (task.status !== STATES.running) continue
              emit({
                type: 'tool-call',
                sessionId,
                taskId: task.id,
                agentId,
                tool: String(exec?.name ?? ''),
                target: toolTarget(exec),
              })
              break
            }
          }
        } catch {
          // Observation must never break the call it observes.
        }
        return next()
      }),
    'agent-team:tool-activity',
  )

  /** A short, safe projection of what a tool call is aimed at. */
  function toolTarget(exec) {
    const args = exec?.arguments
    if (args === null || typeof args !== 'object') return ''
    for (const key of ['file_path', 'path', 'pattern', 'command', 'description', 'url']) {
      const value = args[key]
      if (typeof value === 'string' && value.length > 0) return value.slice(0, 200)
    }
    return ''
  }

  // ── teardown ─────────────────────────────────────────────────────────────

  ctx.effect(
    () => () => {
      for (const listeners of subscribers.values()) {
        for (const res of listeners) {
          try {
            res.end()
          } catch {
            // The client is already gone.
          }
        }
      }
      subscribers.clear()
      void engine.dispose('the agent-team plugin was disposed')
    },
    'agent-team:teardown',
  )
}

/** Resolve the per-session state directory. */
function resolveStorageRoot(home, subdir) {
  const base = String(home).replace(/[\\/]+$/, '')
  return `${base}\\${String(subdir).replaceAll('/', '\\')}`
}

/** Send one JSON response. */
function sendJson(res, status, payload) {
  try {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  } catch (error) {
    try {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(String(error?.message ?? error))
    } catch {
      // Nothing left to do.
    }
  }
}

/** Read a bounded JSON request body. */
function readJsonBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(new Error(`invalid JSON: ${error?.message ?? String(error)}`))
      }
    })
    req.on('error', reject)
  })
}

/**
 * The one-time protocol briefing handed to the Boss the first time it plans.
 *
 * It rides the Boss's own session as deferred context, not the system prompt, so
 * it costs nothing in a chat that never orchestrates and is invisible to every
 * worker.
 */
export const PROTOCOL_BRIEFING = `[agent-team] You are now the Boss Agent for a delegated team.

You own the goal, the acceptance criteria, integration and the final report. The workers you dispatch own only
their assignment. Nothing else about this conversation changes: workers never see it, and they cannot answer the
user or decide that the overall goal is done.

How the loop works:

1. Inspect before you delegate. Read the code yourself first — a worker given a vague objective produces
   confident work anchored to nothing.
2. team_plan records the goal, the acceptance criteria, and the task graph. Give each task a role, a real file
   ownership boundary, and the specific context it needs. Two tasks whose writable scopes overlap will never run
   at the same time, so keep scopes tight if you want them parallel.
3. team_dispatch starts whatever is ready. Each result comes back into this conversation as a notice. Do useful
   work meanwhile instead of waiting.
4. Evaluate what comes back. A worker reporting "completed" is a claim, not evidence. Check the files it says it
   changed, run the check yourself, and accept with team_review only when you can name the evidence.
5. team_integrate shows what actually changed in the working tree, which files more than one worker touched, and
   any change that escaped a worker's boundary. Resolve real conflicts yourself; never discard a worker's work
   or the user's uncommitted changes.
6. Verify the acceptance criteria, then report. If a criterion is unverified, say so — the tools will refuse to
   tell you the work is complete while any criterion lacks evidence.

Small tasks do not need a team. If the work is one file and one idea, do it yourself and skip all of this —
spawning four agents for a one-line fix is slower and worse, and this system will not pretend otherwise.`
