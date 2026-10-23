// Code workspace — the Cordis host plugin.
//
// ── Plane ─────────────────────────────────────────────────────────────────
// HOST plane, mounted from the home patch layer like `browser-lease`,
// `credential-broker` and `agent-team`. It must be: `fs`, `agents` and
// `webServer` are host services, and the whole point is one file API serving
// every session from one place.
//
// ── What it adds, and what it deliberately does not ───────────────────────
// It adds NO new server, NO new UI shell, and NO new file abstraction. The
// browser surface is a third tab in the existing `conversation.view` ring, and
// every byte it shows comes from `ctx.fs` through routes registered on the
// existing web server. The only genuinely new mechanisms are:
//
//   * a workspace jail, so a browser path cannot leave the session's cwd;
//   * version-guarded writes, so a save cannot clobber a concurrent agent edit;
//   * a first-sight baseline vault, so there is something to diff against
//     without git;
//   * an `fs.watch` on the session workspace, so the UI updates without a
//     refresh.
//
// ── Baseline capture is the interesting part ──────────────────────────────
// The best possible "original" for a diff is the file content immediately before
// an agent tool changed it. `tools/pre-execute` runs before the tool body, so
// reading the target there captures exactly that. Combined with seeding on the
// first browser read, a file edited before it was ever opened still diffs
// correctly.
//
// ── Secrets ───────────────────────────────────────────────────────────────
// Credential-shaped files are refused by name/extension before they are read
// (see `files.js`), the jail refuses escapes, and no route ever serialises
// `process.env` or any credential value. Command output is shown because that is
// what the panel is for; the harness's own credential broker never puts a secret
// in a tool result by construction.

import { mkdir } from 'node:fs/promises'
import {
  Workspace,
  WorkspaceError,
  secretReason,
  watchWorkspace,
} from './files.js'
import { BaselineVault, buildDiffReport } from './diff.js'
import { ActivityFeed, activityVerbOf, classifyCommand, targetPathOf } from './activity.js'

export const name = 'code-workspace'

// `fs` and `agents` are genuinely required. `webServer` is acquired reactively
// below (a cold boot can activate this row before that row — the lesson from
// the agent-team plugin, where reading it once at apply time silently shipped a
// build whose routes 404'd).
export const inject = ['fs', 'agents']

const DEFAULTS = {
  /** Files the panel will display at all. */
  maxFileBytes: 2 * 1024 * 1024,
  maxEntriesPerDirectory: 500,
  maxSearchFiles: 3000,
  maxSearchHits: 400,
  /** Baseline vault bounds. */
  baselineMaxFiles: 200,
  baselineMaxBytes: 8 * 1024 * 1024,
  /** Activity ring sizes. */
  maxCommands: 60,
  /** Whether to run the directory watcher at all. */
  watch: true,
  watchDebounceMs: 120,
}

/** Error code → HTTP status, so a refusal is legible to the client. */
const STATUS_BY_CODE = {
  'path-escape': 403,
  'secret-file': 403,
  'not-found': 404,
  'not-a-file': 400,
  'is-directory': 400,
  'unreadable': 400,
  'invalid-path': 400,
  'invalid-body': 400,
  'invalid-query': 400,
  'too-large': 413,
  'stale': 409,
  'conflict': 409,
  'write-failed': 500,
  'no-session': 404,
  'no-workspace': 409,
}

/**
 * The plugin body.
 * @param {any} ctx
 * @param {Record<string, unknown>} config
 */
export function apply(ctx, config) {
  const options = { ...DEFAULTS, ...(config ?? {}) }
  const logger = ctx.logger ?? { info() {}, warn() {}, error() {} }
  const agents = ctx.agents
  const fsService = ctx.fs
  const sandboxPolicy = ctx.get('sandboxPolicy')
  const webServer = ctx.get('webServer')

  /** One live workspace binding per session (workspace + vault + watcher). */
  const bindings = new Map()
  /** Dashboard event subscribers, keyed by session id. */
  const subscribers = new Map()
  /** Recent events per session, so a late joiner is not blind. */
  const eventRing = new Map()
  /** Paths this workspace knows to have changed, per session. */
  const changeSets = new Map()
  const activity = new ActivityFeed({ maxCommands: Number(options.maxCommands) })

  logger.info('[code-workspace] active — %s', webServer === undefined ? 'dashboard routes deferred until webServer exists' : 'dashboard on /api/code-workspace/*')

  // ── session → workspace ──────────────────────────────────────────────────
  //
  // The workspace root is `session.header.cwd`. `Session` exposes `header`, not
  // `meta`; reading the wrong property silently resolves against the server's own
  // cwd instead of the workspace (the bug that emptied every scope snapshot in the
  // agent-team plugin), so the accessor is spelled out once, here, in bindingFor.

  /** The binding for one session, created on first use. */
  function bindingFor(sessionId) {
    const existing = bindings.get(sessionId)
    if (existing !== undefined) return existing
    const agent = agents.get(sessionId)
    const root = agent?.session?.header?.cwd
    if (typeof root !== 'string' || root.length === 0) {
      throw new WorkspaceError(
        'no-workspace',
        `session ${sessionId} is not live, so its workspace root cannot be resolved`,
      )
    }
    const workspace = new Workspace({
      root,
      fs: fsService,
      sandboxPolicy,
      // Handed to the sandbox policy so the session's own cwd is the write
      // boundary: `resolve({})` uses the agentless fallback root instead, which
      // denies every write as "outside the workspace".
      session: agent.session,
      logger,
      limits: {
        maxFileBytes: Number(options.maxFileBytes),
        maxEntriesPerDirectory: Number(options.maxEntriesPerDirectory),
        maxSearchFiles: Number(options.maxSearchFiles),
        maxSearchHits: Number(options.maxSearchHits),
      },
      observe(target, payload) {
        try {
          ctx.emit('fs/observed', target, payload)
        } catch {
          // Observation bookkeeping is best effort.
        }
      },
    })
    const vault = new BaselineVault({
      maxFiles: Number(options.baselineMaxFiles),
      maxBytes: Number(options.baselineMaxBytes),
    })
    const binding = { sessionId, workspace, vault, watcher: null, root, knownPaths: new Set() }
    bindings.set(sessionId, binding)
    if (options.watch === true) startWatcher(binding)
    changeSets.set(sessionId, changeSets.get(sessionId) ?? new Map())
    return binding
  }

  /** Start the directory watcher for one binding, if it is not already running. */
  function startWatcher(binding) {
    if (binding.watcher !== null) return
    binding.watcher = watchWorkspace({
      root: binding.root,
      logger,
      debounceMs: Number(options.watchDebounceMs),
      onChange(change) {
        try {
          // Atomic writes publish through a short-lived sibling
          // (`.<name>.<pid>.<uuid>.tmpdir` containing `<name>.tmp`) that is
          // renamed or deleted before anyone can list it. Reporting anything
          // inside that temp dir would badge a phantom "added" entry and make
          // the panel request a path that is already gone.
          if (/\.\d+\.[0-9a-f-]{8,}\.tmpdir(\/|$)/i.test(String(change.path))) return
          const set = changeSets.get(binding.sessionId) ?? new Map()
          const known = set.get(change.path)
          if (known === undefined) {
            // A path the workspace has never listed is a CREATE as far as this
            // session can tell; one it has listed is a MODIFY. Without this the
            // tree badged brand-new files as "M", which is a claim the watcher
            // cannot actually support.
            const wasListed = binding.knownPaths.has(change.path)
            set.set(change.path, { status: wasListed ? 'modified' : 'added', at: Date.now() })
            binding.knownPaths.add(change.path)
          } else {
            known.at = Date.now()
          }
          changeSets.set(binding.sessionId, set)
          emit(binding.sessionId, { type: 'fs-change', path: change.path, kind: change.kind })
        } catch (error) {
          logger.warn('[code-workspace] watcher callback failed: %s', error?.message ?? String(error))
        }
      },
    })
    if (binding.watcher.healthy === false) {
      logger.warn('[code-workspace] file watching unavailable for %s; the panel will need manual refresh', binding.root)
    }
  }

  /** Resolve a session id from a query string or JSON body, or fail loudly. */
  function sessionOf(value) {
    const sessionId = typeof value === 'string' ? value : ''
    if (sessionId === '') throw new WorkspaceError('no-session', 'sessionId is required')
    return sessionId
  }

  // ── events ───────────────────────────────────────────────────────────────

  /** Publish one dashboard event to every subscriber of that session. */
  function emit(sessionId, event) {
    const payload = { at: Date.now(), ...event }
    const ring = eventRing.get(sessionId) ?? []
    ring.push(payload)
    if (ring.length > 240) ring.splice(0, ring.length - 240)
    eventRing.set(sessionId, ring)
    const listeners = subscribers.get(sessionId)
    if (listeners === undefined) return
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    for (const res of listeners) {
      try {
        res.write(frame)
      } catch {
        listeners.delete(res)
      }
    }
  }

  // Record the pre-change content of any file an agent tool is about to touch,
  // and report the call as started. `pre-execute` runs BEFORE the tool body, so
  // this is the only point at which the "before" state is still on disk.
  ctx.effect(
    () =>
      ctx.on('tools/pre-execute', async (exec, next) => {
        let delegated = false
        const delegate = () => {
          delegated = true
          return next()
        }
        try {
          const sessionId = exec?.agent?.id
          if (sessionId === undefined || sessionId === null) return delegate()
          const toolName = String(exec?.name ?? '')
          const args = exec?.arguments
          activity.begin(String(sessionId), {
            callId: String(exec?.callId ?? `${toolName}-${Date.now()}`),
            name: toolName,
            args,
          })
          emit(String(sessionId), {
            type: 'activity-start',
            verb: activityVerbOf(toolName, args),
            tool: toolName,
            target: targetPathOf(toolName, args) ?? null,
            command: typeof args?.command === 'string' ? args.command : null,
            callId: String(exec?.callId ?? ''),
          })
          if (toolName === 'write' || toolName === 'edit') {
            const target = targetPathOf(toolName, args)
            if (typeof target === 'string') await captureBaseline(String(sessionId), target)
          }
          return delegate()
        } catch (error) {
          logger.warn('[code-workspace] pre-execute observer failed: %s', error?.message ?? String(error))
          if (delegated) throw error
          return next()
        }
      }),
    'code-workspace:pre-execute',
  )

  // Report the completed call, including shell output for the execution panel.
  ctx.effect(
    () =>
      ctx.on('tools/result', (exec, result) => {
        try {
          const sessionId = exec?.agent?.id
          if (sessionId === undefined || sessionId === null) return
          const toolName = String(exec?.name ?? '')
          const content = Array.isArray(result?.content)
            ? result.content
                .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                .map((block) => block.text)
                .join('\n')
            : ''
          const finished = activity.end(String(sessionId), {
            callId: String(exec?.callId ?? ''),
            name: toolName,
            isError: result?.isError === true,
            content,
            meta: result?.meta,
          })
          const verb = activityVerbOf(toolName, exec?.arguments)
          const kind = toolName === 'pwsh' || toolName === 'bash'
            ? classifyCommand(exec?.arguments?.command)
            : 'tool'
          emit(String(sessionId), {
            type: 'activity-end',
            tool: toolName,
            verb,
            kind,
            target: targetPathOf(toolName, exec?.arguments) ?? null,
            command: typeof exec?.arguments?.command === 'string' ? exec.arguments.command : null,
            isError: result?.isError === true,
            durationMs: Math.max(0, finished.endedAt - finished.startedAt),
            output: content.length > 8000 ? `${content.slice(0, 8000)}\n…[truncated]` : content,
            callId: String(exec?.callId ?? ''),
          })
        } catch (error) {
          logger.warn('[code-workspace] result observer failed: %s', error?.message ?? String(error))
        }
      }),
    'code-workspace:result',
  )

  /**
   * Seed the baseline vault for a path an agent tool is about to change, and
   * mark it as added or modified.
   *
   * Paths outside the workspace are ignored. An agent routinely edits files
   * elsewhere (`~/.dsh/plugins/...` here), and `targetPathOf` hands those over as
   * absolute paths; without this guard they landed in the change set as
   * workspace-relative strings that resolve to nothing, and the panel reported
   * them as `deleted`. A workspace view must report the workspace.
   * @param {string} sessionId
   * @param {string} rawPath
   */
  async function captureBaseline(sessionId, rawPath) {
    let binding
    try {
      binding = bindingFor(sessionId)
    } catch {
      return
    }
    let relative
    try {
      relative = binding.workspace.resolveSafe(String(rawPath).replaceAll('\\', '/'))
    } catch {
      return
    }
    if (relative === '') return
    const set = changeSets.get(sessionId) ?? new Map()
    changeSets.set(sessionId, set)
    try {
      const file = await binding.workspace.read(relative)
      binding.vault.seed(relative, file.content)
      set.set(relative, { status: 'modified', at: Date.now(), agent: true })
    } catch (error) {
      // A path that does not exist yet is a CREATE: there is no baseline, and the
      // panel should say "added" rather than "unchanged".
      if (error?.code === 'not-found') {
        binding.vault.seed(relative, '')
        set.set(relative, { status: 'added', at: Date.now(), agent: true })
      }
    }
  }

  // ── HTTP routes ──────────────────────────────────────────────────────────

  /**
   * Create one directory inside the session workspace.
   *
   * The jail and the secret-name policy are the same ones every other route
   * uses: the path is normalised with `resolveSafe` first, and a name that would
   * be credential-shaped is refused by name before anything is created. Missing
   * ancestors are created recursively (`src/components` works in one go), which
   * is what "create a folder" means for a project scaffold.
   * @param {any} binding
   * @param {string} relativePath
   * @returns {Promise<{ path: string }>}
   */
  async function createDirectory(binding, relativePath) {
    const relative = binding.workspace.resolveSafe(relativePath)
    if (relative === '') throw new WorkspaceError('invalid-path', 'a folder name is required')
    const blocked = secretReason(relative)
    if (blocked !== null) {
      throw new WorkspaceError('secret-file', `refusing to create ${relative}: ${blocked}`)
    }
    const existing = await binding.workspace.statOf(relative)
    if (existing.exists === true) {
      throw new WorkspaceError('conflict', `"${relative}" already exists`)
    }
    const absolute = binding.workspace.absoluteOf(relative)
    try {
      await mkdir(absolute, { recursive: true })
    } catch (error) {
      throw new WorkspaceError(
        'write-failed',
        `cannot create folder "${relative}": ${error?.message ?? String(error)}`,
      )
    }
    return { path: relative }
  }

  /**
   * Create one empty file inside the session workspace.
   *
   * Creation writes through `workspace.write` for the same two guarantees the
   * editor has: the path is jailed and the name policy is applied, and an
   * existing file refuses the write with the ordinary stale/conflict error
   * instead of silently overwriting it. A missing parent is reported as such
   * rather than letting ENOENT surface as an opaque failure.
   * @param {any} binding
   * @param {string} relativePath
   * @returns {Promise<{ path: string }>}
   */
  async function createFile(binding, relativePath) {
    const relative = binding.workspace.resolveSafe(relativePath)
    if (relative === '') throw new WorkspaceError('invalid-path', 'a file name is required')
    const blocked = secretReason(relative)
    if (blocked !== null) {
      throw new WorkspaceError('secret-file', `refusing to create ${relative}: ${blocked}`)
    }
    const slash = relative.lastIndexOf('/')
    const parentRelative = slash === -1 ? '' : relative.slice(0, slash)
    const parent = await binding.workspace.statOf(parentRelative)
    if (parent.exists !== true || parent.type !== 'directory') {
      throw new WorkspaceError(
        'not-found',
        `cannot create "${relative}": the folder "${parentRelative || '.'}" does not exist`,
      )
    }
    // `write` refuses an existing path when no version is presented, so creation
    // can never clobber a file the agent or the user already has.
    await binding.workspace.write(relative, '', null)
    return { path: relative }
  }

  /**
   * Register every route on whichever context owns `webServer`.
   * @param {any} host
   */
  function registerRoutes(host) {
    const route = (path, handler) =>
      host.effect(
        () => host.webServer.register({ kind: 'exact', path, handler }),
        `code-workspace:${path}`,
      )

    route('/api/code-workspace/status', async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sessionId = sessionOf(url.searchParams.get('sessionId'))
        const binding = bindingFor(sessionId)
        const set = changeSets.get(sessionId) ?? new Map()
        const snapshot = activity.snapshot(sessionId)
        const watching = binding.watcher !== null && binding.watcher.healthy === true
        // Resolve each known change against the disk right now, so a file the
        // agent deleted is reported as deleted rather than as "modified", and a
        // path whose content matches its baseline is not claimed as a change.
        const entries = [...set.entries()].slice(0, 80)
        const changes = (await Promise.all(
          entries.map(async ([path, change]) => {
            const stat = await binding.workspace.statOf(path).catch(() => ({ exists: false }))
            if (stat.exists === false) {
              return { path, status: 'deleted', agent: change.agent === true, human: change.human === true, at: change.at }
            }
            // A directory is not a change. The watcher reports one whenever its
            // children change, and listing it badges a folder as a modified file.
            if (stat.type !== 'file') return null
            if (change.status === 'added') {
              return { path, status: 'added', agent: change.agent === true, human: change.human === true, at: change.at }
            }
            const baseline = binding.vault.get(path)
            if (baseline !== undefined) {
              // Content comparison is the only honest source of "modified".
              let current
              try {
                current = (await binding.workspace.read(path)).content
              } catch {
                current = undefined
              }
              if (current === baseline) return null
              return { path, status: 'modified', agent: change.agent === true, human: change.human === true, at: change.at }
            }
            // Something touched this path, but with no baseline there is nothing to
            // compare against — say "changed", not "modified".
            return { path, status: 'unknown', agent: change.agent === true, human: change.human === true, at: change.at }
          }),
        )).filter((entry) => entry !== null)
        sendJson(res, 200, {
          sessionId,
          root: binding.root.replaceAll('\\', '/'),
          name: binding.root.replaceAll('\\', '/').split('/').filter(Boolean).pop() ?? '',
          watching,
          git: false,
          diffSource: 'baseline',
          activity: snapshot.current,
          idle: snapshot.idle,
          runningCount: snapshot.running.length,
          changes,
          baseline: binding.vault.stats(),
          limits: {
            maxFileBytes: Number(options.maxFileBytes),
            maxSearchFiles: Number(options.maxSearchFiles),
          },
        })
      } catch (error) {
        sendError(res, error)
      }
    })

    route('/api/code-workspace/tree', async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const binding = bindingFor(sessionOf(url.searchParams.get('sessionId')))
        const path = url.searchParams.get('path') ?? ''
        const listing = await binding.workspace.list(path)
        // Remember what this session has actually listed: it is the difference
        // between "that file is new" and "that file changed".
        for (const entry of listing.entries) binding.knownPaths.add(entry.path)
        const set = changeSets.get(url.searchParams.get('sessionId')) ?? new Map()
        sendJson(res, 200, {
          path: listing.path,
          truncated: listing.truncated,
          entries: listing.entries.map((entry) => ({
            ...entry,
            status: set.get(entry.path)?.status ?? null,
          })),
        })
      } catch (error) {
        sendError(res, error)
      }
    })

    route('/api/code-workspace/file', async (req, res) => {
      try {
        if (req.method === 'PUT') {
          const body = await readJsonBody(req)
          const sessionId = sessionOf(body?.sessionId)
          const binding = bindingFor(sessionId)
          const path = String(body?.path ?? '')
          if (req.headers['x-code-workspace'] === undefined) {
            sendJson(res, 403, { error: 'missing x-code-workspace header' })
            return
          }
          const outcome = await binding.workspace.write(path, body?.content, body?.expectedVersion)
          const set = changeSets.get(sessionId) ?? new Map()
          changeSets.set(sessionId, set)
          set.set(outcome.path, {
            status: outcome.created ? 'added' : 'modified',
            at: Date.now(),
            human: true,
          })
          emit(sessionId, { type: 'file-saved', path: outcome.path, human: true })
          const file = await binding.workspace.read(outcome.path)
          sendJson(res, 200, { ...outcome, file })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sessionId = sessionOf(url.searchParams.get('sessionId'))
        const binding = bindingFor(sessionId)
        const path = url.searchParams.get('path') ?? ''
        const file = await binding.workspace.read(path)
        // First sight wins: whatever the browser first sees becomes the baseline.
        if (!file.binary && !file.tooLarge) binding.vault.seed(file.path, file.content)
        sendJson(res, 200, file)
      } catch (error) {
        if (error?.code === 'stale') {
          // Hand the client the current content so it can offer a real choice
          // instead of just failing.
          try {
            const binding = bindingFor(String((error?.detail ?? {}).sessionId ?? ''))
            void binding
          } catch {
            // Ignore: the body below is the useful part.
          }
        }
        sendError(res, error)
      }
    })

    route('/api/code-workspace/create', async (req, res) => {
      try {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'POST only' })
          return
        }
        if (req.headers['x-code-workspace'] === undefined) {
          sendJson(res, 403, { error: 'missing x-code-workspace header' })
          return
        }
        const body = await readJsonBody(req)
        const sessionId = sessionOf(body?.sessionId)
        const binding = bindingFor(sessionId)
        const kind = String(body?.kind ?? '')
        const target = String(body?.path ?? '')
        if (kind !== 'file' && kind !== 'directory') {
          throw new WorkspaceError('invalid-body', 'kind must be "file" or "directory"')
        }
        const created = kind === 'directory'
          ? await createDirectory(binding, target)
          : await createFile(binding, target)
        const set = changeSets.get(sessionId) ?? new Map()
        changeSets.set(sessionId, set)
        set.set(created.path, { status: 'added', at: Date.now(), human: true })
        binding.knownPaths.add(created.path)
        emit(sessionId, { type: 'file-saved', path: created.path, kind })
        sendJson(res, 200, { path: created.path, kind, created: true })
      } catch (error) {
        sendError(res, error)
      }
    })

    route('/api/code-workspace/search', async (req, res) => {
      try {
        const body = await readJsonBody(req)
        const sessionId = sessionOf(body?.sessionId)
        const binding = bindingFor(sessionId)
        const result = await binding.workspace.search(String(body?.query ?? ''), {
          mode: body?.mode === 'text' ? 'text' : 'files',
          caseSensitive: body?.caseSensitive === true,
        })
        sendJson(res, 200, result)
      } catch (error) {
        sendError(res, error)
      }
    })

    route('/api/code-workspace/diff', async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sessionId = sessionOf(url.searchParams.get('sessionId'))
        const binding = bindingFor(sessionId)
        const path = url.searchParams.get('path') ?? ''
        const relative = binding.workspace.resolveSafe(path)
        const baseline = binding.vault.get(relative)
        let current = ''
        let missing = false
        try {
          const file = await binding.workspace.read(relative)
          current = file.content
        } catch (error) {
          if (error?.code === 'not-found') missing = true
          else throw error
        }
        if (missing) {
          sendJson(res, 200, {
            path: relative,
            available: baseline !== undefined,
            deleted: true,
            reason: 'the file no longer exists on disk',
            stats: { added: 0, removed: baseline === undefined ? 0 : baseline.split('\n').length, hunks: 0 },
            hunks: [],
            coarse: false,
            truncated: false,
          })
          return
        }
        sendJson(res, 200, buildDiffReport({ path: relative, baseline, current }))
      } catch (error) {
        sendError(res, error)
      }
    })

    route('/api/code-workspace/activity', async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sessionId = sessionOf(url.searchParams.get('sessionId'))
        sendJson(res, 200, { sessionId, ...activity.snapshot(sessionId) })
      } catch (error) {
        sendError(res, error)
      }
    })

    route('/api/code-workspace/events', (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sessionId = sessionOf(url.searchParams.get('sessionId'))
        // Touch the binding so the watcher is running before the client waits.
        bindingFor(sessionId)
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.write(': connected\n\n')
        for (const event of (eventRing.get(sessionId) ?? []).slice(-40)) {
          res.write(`data: ${JSON.stringify(event)}\n\n`)
        }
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
        }, 20000)
        if (typeof heartbeat.unref === 'function') heartbeat.unref()
        const close = () => {
          clearInterval(heartbeat)
          listeners.delete(res)
        }
        req.on('close', close)
        req.on('error', close)
      } catch (error) {
        sendError(res, error)
      }
    })
  }

  // ALWAYS go through `ctx.inject`, never the plugin's own context.
  //
  // `host.webServer` is a declared-service property read, and Cordis throws
  // "cannot get property … without inject" for a service this plugin does not
  // inject. Passing `ctx` here as a "fast path when webServer already exists"
  // therefore failed the whole `apply()` — no routes, and none of the tool
  // observers below — and only when the row happened to activate AFTER the
  // webserver row, which is exactly the ordering a warm reload produces. The
  // injected context is correct in both orderings, so there is no fast path.
  ctx.inject(['webServer'], (host) => registerRoutes(host))

  // ── teardown ─────────────────────────────────────────────────────────────

  ctx.effect(
    () => () => {
      for (const binding of bindings.values()) {
        if (binding.watcher !== null) binding.watcher.close()
      }
      bindings.clear()
      for (const listeners of subscribers.values()) {
        for (const res of listeners) {
          try {
            res.end()
          } catch {
            // Already gone.
          }
        }
      }
      subscribers.clear()
    },
    'code-workspace:teardown',
  )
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

/** Map a workspace error onto a status code and a legible message. */
function sendError(res, error) {
  if (error instanceof WorkspaceError) {
    const status = STATUS_BY_CODE[error.code] ?? 400
    sendJson(res, status, {
      error: error.message,
      code: error.code,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    })
    return
  }
  sendJson(res, 500, { error: error?.message ?? String(error), code: 'internal' })
}

/** Read a bounded JSON request body. */
function readJsonBody(req, limit = 6_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new WorkspaceError('too-large', 'request body too large'))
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
        reject(new WorkspaceError('invalid-body', `invalid JSON: ${error?.message ?? String(error)}`))
      }
    })
    req.on('error', reject)
  })
}
