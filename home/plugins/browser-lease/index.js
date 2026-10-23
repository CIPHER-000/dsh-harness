// dsh-browser-lease
//
// Host plugin: serialize access to the shared MCP browser across sessions.
//
// ── Why this exists ─────────────────────────────────────────────────────────
// The `browser` MCP server (Playwright MCP) is a single process for the whole
// DSH host, and `dsh-mcp-client` reserves its `serverName` per APP — keyed off
// `ctx.root`, not off a session scope (see its `mcp-client.serverName` effect).
// A second instance claiming `serverName: browser` is therefore rejected
// outright, even inside an agent preset with an `isolate` realm. So per-session
// browsers are not reachable, and every session shares ONE browser: one window,
// one browser context, one "current page" pointer.
//
// Left alone, two sessions doing browser work at the same time interleave their
// calls. Session A navigates, session B navigates, then A's next click lands on
// B's page — each session's multi-step test silently corrupts the other, and
// the failure looks like a flaky assertion rather than a collision.
//
// ── What this does ──────────────────────────────────────────────────────────
// A process-wide, TURN-scoped lease over the browser tools:
//
//   * The first session to call a browser tool takes the lease.
//   * Another session's browser call waits for the lease, then takes it.
//   * If the wait times out the call is DENIED with a reason, so the model sees
//     a clean, self-explanatory tool error instead of corrupting the page that
//     another session is mid-way through testing.
//   * The lease is released when its holder's turn ends (`agent/status` ->
//     `idle`, and `agent/disposed`), with a safety TTL in case that signal is
//     ever missed.
//
// ── Why turn-scoped and not idle-scoped ─────────────────────────────────────
// An agent routinely thinks for tens of seconds between two browser calls. An
// idle timeout would hand the browser to another session in the middle of that
// gap — exactly the collision this plugin exists to prevent. The lease is
// therefore held for the whole turn and released only when the turn really
// ends.
//
// Known trade-off: a session that touches the browser once and then spends many
// minutes on unrelated work keeps the lease for that whole turn, so another
// session waits (and eventually sees a denial) rather than taking over. That is
// deliberate — a visible, recoverable denial is strictly better than the silent
// corruption this replaces.
//
// Denying uses the harness's own pre-execute decision, so the registry
// materializes the failure and this plugin never constructs a
// ToolExecutionResult by hand.
//
// ── Verified ────────────────────────────────────────────────────────────────
// 2026-09-08, two agents racing on identical 5-call browser sequences: the loser
// was denied with this plugin's message naming the holder's session id, the
// holder's page survived untouched for its full sequence (Playwright's own
// snapshot artifacts show the loser's page entering the window only after the
// holder finished), and the loser succeeded on retry.

export const name = 'browser-lease'

// No injected service: `ctx.on` listeners attach to this row's own fiber and
// receive events bubbled from every agent scope. Injecting a service here would
// only delay activation without changing delivery.
export const inject = []

const DEFAULTS = {
  toolPrefix: 'mcp__browser__',
  // Generous on purpose. Measured behaviour (2026-09-08): in a two-agent race a
  // 45s budget expired ~14s before the holder released, so the loser took a
  // hard denial even though waiting a moment longer would have succeeded.
  // Waiting is always preferable to failing the call, so the default is wide;
  // a denial is a genuine last resort, not the normal path.
  waitTimeoutMs: 120000,
  safetyTtlMs: 600000,
  pollIntervalMs: 250,
}

/**
 * Process-wide lease state. ESM module scope is per loaded module instance, so
 * every session in this DSH process shares exactly this one holder.
 * @type {{ id: unknown, expiresAt: number } | null}
 */
let holder = null

/** Drop the lease if its safety TTL has passed (missed release signal). */
function expireIfStale() {
  if (holder !== null && holder.expiresAt <= Date.now()) {
    holder = null
    return true
  }
  return false
}

/**
 * Try to take (or refresh) the lease for one session.
 * @returns true when the caller now owns the browser.
 */
function take(id, safetyTtlMs) {
  expireIfStale()
  if (holder === null) {
    holder = { id, expiresAt: Date.now() + safetyTtlMs }
    return true
  }
  if (holder.id === id) {
    holder.expiresAt = Date.now() + safetyTtlMs
    return true
  }
  return false
}

/**
 * Release the lease, optionally only when held by `id`.
 * @returns true when a lease was actually released.
 */
function release(id) {
  if (holder === null) return false
  if (id !== undefined && holder.id !== id) return false
  holder = null
  return true
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function apply(ctx, config) {
  const options = { ...DEFAULTS, ...(config ?? {}) }
  const prefix = String(options.toolPrefix)
  const waitTimeoutMs = Number(options.waitTimeoutMs)
  const safetyTtlMs = Number(options.safetyTtlMs)
  const pollIntervalMs = Number(options.pollIntervalMs)

  ctx.logger.info(
    '[browser-lease] active — serializing %s* (wait %sms, safety ttl %sms)',
    prefix,
    waitTimeoutMs,
    safetyTtlMs,
  )

  ctx.on('tools/pre-execute', async (exec, next) => {
    // This listener sees EVERY tool call, so a fault in it must never break a
    // tool that has nothing to do with the browser. `delegated` records whether
    // the call already moved down the pipeline: `next()` may be invoked at most
    // once, so a later failure has to propagate rather than re-dispatch.
    let delegated = false
    const delegate = () => {
      delegated = true
      return next()
    }

    try {
      const toolName = exec?.name
      if (typeof toolName !== 'string' || !toolName.startsWith(prefix)) return delegate()

      const agentId = exec?.agent?.id
      if (agentId === undefined || agentId === null) return delegate()

      // Fast path: free, already ours, or stale.
      if (take(agentId, safetyTtlMs)) return delegate()

      // Another session holds the browser. Wait for it rather than interleave.
      const deadline = Date.now() + waitTimeoutMs
      for (;;) {
        if (exec?.signal?.aborted === true) {
          // The caller gave up; let the pipeline report the cancellation itself.
          return delegate()
        }
        if (Date.now() >= deadline) break
        await sleep(pollIntervalMs)
        if (take(agentId, safetyTtlMs)) {
          ctx.logger.info('[browser-lease] session %s acquired the browser after waiting', agentId)
          return delegate()
        }
      }

      expireIfStale()
      const busyWith = holder === null ? 'another session' : `session ${holder.id}`
      ctx.logger.warn(
        '[browser-lease] denied %s for session %s — browser held by %s',
        toolName,
        agentId,
        busyWith,
      )
      return {
        kind: 'deny',
        reason:
          `The shared browser is in use by ${busyWith}, which is part-way through its own ` +
          'browser work. Running this now would navigate the page out from under that session ' +
          'and corrupt both tests. Wait for that session to finish (or ask the user to pause ' +
          'it), then retry this call.',
      }
    } catch (error) {
      if (delegated) throw error
      ctx.logger.warn(
        '[browser-lease] pre-execute wrapper failed, allowing the call untouched: %s',
        error?.message ?? String(error),
      )
      return next()
    }
  })

  /** Release the browser when the session holding it stops working. */
  const releaseFor = (agent, why) => {
    const id = agent?.id
    if (id === undefined || id === null) return
    if (release(id)) ctx.logger.info('[browser-lease] session %s released the browser (%s)', id, why)
  }

  ctx.on('agent/status', (payload) => {
    if (payload?.status === 'idle') releaseFor(payload.agent, 'turn ended')
  })

  ctx.on('agent/disposed', (payload) => {
    releaseFor(payload.agent, 'agent disposed')
  })
}
