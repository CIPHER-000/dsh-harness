// dsh-credential-broker — core logic.
//
// ── What this is ────────────────────────────────────────────────────────────
// Credential brokering: the sanctioned way for a human to hand ONE agent a
// named, scoped, expiring, revocable third-party credential, without the value
// ever entering the chat transcript.
//
// It is sandbox escalation generalised along one axis. Escalation asks "may this
// call write outside the workspace?"; brokering asks "may this agent hold this
// named, scoped credential for a while?". The choreography is the same one
// `@deepseek-ai/dsh-sandbox`'s `approveEscalation` established, and deliberately
// so: validate the request first, refuse before prompting when the request cannot
// be satisfied, resolve the human's decision through `ctx.approval` BEFORE
// anything is obtained, and give every non-grant outcome its own verbatim,
// fail-closed message. Nothing here executes on a refusal.
//
// ── Composition ─────────────────────────────────────────────────────────────
// Every harness service arrives through `ports`, so this file has no imports and
// no knowledge of Cordis. `index.js` wires the real `ctx` services in; the test
// suite wires fakes in and drives the failure modes directly. That split is why
// "denied", "approvals disabled", "expired device code" and "scope escalation"
// are testable as plain function calls rather than as an integration harness.
//
// ── Where the secret lives ──────────────────────────────────────────────────
// In the harness credential store, as an opaque `grant` record payload — the one
// place the harness already keeps secrets, with cross-process locking, atomic
// 0600/0700 writes, enumeration for a user-facing surface, and per-operation
// resolution. The store's own README is explicit that this is NOT a boundary
// against the agent's own same-UID processes, and this broker does not pretend
// otherwise. What brokering actually buys is: the value is never a tool result
// by construction (every model-facing projection is a whitelist), reaching it
// requires a deliberate and auditable act, the grant is scoped, expiring and
// revocable, and least privilege is decided by the human at approval time.
//
// ── Two record shapes, and why ──────────────────────────────────────────────
//   credential-broker/<provider>-a<digest>  An AGENT-BOUND GRANT. The only thing
//       a mount can consume. Bound to the exact agent (and session) that
//       requested it, so a subagent or fork inherits nothing.
//   credential-broker/<provider>-local      A DURABLE TOKEN CACHE. Never mounted
//       directly. It exists so a later session can reuse an already-approved
//       token instead of making the human walk through the provider's device
//       flow again — and only when the cached scope already covers the new
//       request, so a cache can never be a route to MORE access.

import { PROVIDERS, indexProviders } from './providers.js'
import { createRedactor, containsAny } from './redact.js'

// Mirrored from `@deepseek-ai/dsh-credentials` so this plugin needs no bare
// import (an out-of-tree plugin cannot resolve `@deepseek-ai/*` specifiers). The
// store re-validates every key it is handed, so a drift here fails loudly at the
// first write rather than silently addressing the wrong record.
/** Both halves of a `CredentialKey`. @see dsh-credentials `KEY_SEGMENT_PATTERN` */
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/
/** A `CredentialRef`: a POSIX shell identifier usable as an environment name. */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The owning plugin's registered name — the scope segment of every key we write. */
const SCOPE = 'credential-broker'
/** Envelope version, so a future shape can be recognised rather than misread. */
const ENVELOPE_VERSION = 1

/**
 * Process-local flow counter. Part of every flow id, so two flows started in the
 * same millisecond still get distinct ids — a correlation key that can collide is
 * worse than none, because it reads as authoritative.
 */
let flowCounter = 0

/** Defaults. Every one is overridable from the plugin's `config` block. */
export const DEFAULTS = {
  /** `this-session` lifetime ceiling, when the session ends later than this. */
  sessionTtlMs: 12 * 60 * 60 * 1000,
  /** `this-task` lifetime ceiling. */
  taskTtlMs: 2 * 60 * 60 * 1000,
  /** Hard ceiling on how long a pending device flow is polled, whatever `expires_in` says. */
  devicePollCeilingMs: 30 * 60 * 1000,
  /** Ceiling on how long a browser-login wait is polled. */
  browserPollCeilingMs: 15 * 60 * 1000,
  /** Fallback poll interval when a provider omits `interval` (RFC 8628 requires ≥5s). */
  defaultPollIntervalMs: 5000,
  /** How much `slow_down` adds to the interval, per RFC 8628. */
  slowDownIncrementMs: 5000,
  /** Timeout for one brokered command, matching the shell tool's own default. */
  execTimeoutMs: 120000,
}

/** A refusal or failure that the model should read verbatim. */
export class CredentialBrokerError extends Error {
  /**
   * @param {string} message - model-facing text, already prefixed and actionable.
   * @param {string} code - a stable machine-readable tag.
   */
  constructor(message, code) {
    super(message)
    this.name = 'CredentialBrokerError'
    this.code = code
  }
}

/** Refuse with the shared marker so every brokering denial reads the same way. */
function refuse(code, text) {
  return new CredentialBrokerError(`[credential: ${text}]`, code)
}

/**
 * Assert that a value is admissible as a record payload, BEFORE it reaches the
 * store.
 *
 * This mirrors `dsh-credentials-local`'s own admission rule — lossless JSON, and
 * an object is a plain object (`Object.getPrototypeOf(value) === Object.prototype`)
 * or an array — for two reasons. The store refuses a payload it could not read
 * back exactly, and its diagnostic names only the record key, leaving the caller
 * to guess which field was at fault. And the rule is easy to violate by accident:
 * a single `undefined` (the natural result of an optional field, and the one
 * value `JSON.stringify` silently drops) is enough, which would turn a working
 * grant write into a failure at the last step. Failing here names the exact path.
 *
 * @param {string} path - the subject named in a diagnostic, free of any value.
 * @param {unknown} value - the payload or nested value to admit.
 * @param {Set<unknown>} [seen] - objects on the current path, for cycle detection.
 * @throws {CredentialBrokerError} code `BAD_PAYLOAD` naming `path`.
 */
function assertJsonSafe(path, value, seen = new Set()) {
  if (value === null) return
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return
  if (kind === 'number') {
    if (Number.isFinite(value)) return
    throw refuse('BAD_PAYLOAD', `the grant envelope's ${path} holds a non-finite number, which the credential store cannot read back`)
  }
  if (kind !== 'object') {
    throw refuse(
      'BAD_PAYLOAD',
      `the grant envelope's ${path} is a ${kind}; the credential store admits only lossless JSON, so an absent optional field must be null rather than undefined`,
    )
  }
  if (seen.has(value)) throw refuse('BAD_PAYLOAD', `the grant envelope's ${path} is cyclic`)
  if (Array.isArray(value)) {
    seen.add(value)
    for (let index = 0; index < value.length; index += 1) assertJsonSafe(`${path}[${index}]`, value[index], seen)
    seen.delete(value)
    return
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    throw refuse(
      'BAD_PAYLOAD',
      `the grant envelope's ${path} is not a plain object; build it from ordinary literals in this module's realm so the store can read it back`,
    )
  }
  seen.add(value)
  for (const [key, nested] of Object.entries(value)) assertJsonSafe(`${path}.${key}`, nested, seen)
  seen.delete(value)
}

/** The credential-store key for one agent-bound grant. */
function grantKey(providerId, holder) {
  return keyOf(`${providerId}-a${holder}`)
}

/** The credential-store key for one provider's durable token cache. */
function cacheKey(providerId) {
  return keyOf(`${providerId}-local`)
}

/**
 * Build one `<scope>/<id>` key string, refusing an unaddressable one here rather
 * than letting the store throw later with less context.
 * @param {string} id - record id segment.
 * @returns {string} the joined key.
 */
function keyOf(id) {
  if (!KEY_SEGMENT_PATTERN.test(SCOPE) || !KEY_SEGMENT_PATTERN.test(id)) {
    throw new CredentialBrokerError(
      `[credential: internal addressing error — "${SCOPE}/${id}" is not a storable credential key]`,
      'BAD_KEY',
    )
  }
  return `${SCOPE}/${id}`
}

/**
 * Derive a stable, grammar-safe holder segment from an opaque agent id.
 * The real id cannot be used directly: the store's grammar is
 * `^[a-z][a-z0-9-]*$`, and an agent id is not required to match it.
 * @param {string} agentId - the executing agent's id.
 * @returns {Promise<string>} 12 lowercase hex characters.
 */
async function holderDigest(agentId) {
  const bytes = new TextEncoder().encode(String(agentId))
  if (globalThis.crypto?.subtle !== undefined) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    return [...new Uint8Array(digest).slice(0, 6)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
  }
  // Deterministic fallback with no cryptographic claim: it only has to be stable
  // and collision-resistant enough to separate agents in one harness home.
  let hash = 0x811c9dc5
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0').slice(0, 12)
}

/** Sleep that unblocks immediately when the signal aborts. */
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve()
    const timer = setTimeout(finish, ms)
    function finish() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    signal?.addEventListener('abort', finish, { once: true })
  })
}

/**
 * Create the broker over injected ports.
 *
 * @param {object} ports - every effect the broker has on the world.
 * @param {object} ports.credentials - the `ctx.credentials` service (or a fake).
 * @param {object} [ports.jobs] - the `ctx.jobs` registry, when mounted.
 * @param {object} [ports.shell] - the `ctx.shell` executor, for `credential_exec`.
 * @param {(req: object) => Promise<string>} [ports.approvalRequest] - `ctx.approval.request`, bound.
 * @param {(session: object) => string} [ports.approvalPolicy] - the session's effective `ask`/`never`.
 * @param {(url: string, init: object) => Promise<object>} [ports.fetchImpl] - HTTP, injectable for tests.
 * @param {(name: string, args: object, signal?: AbortSignal) => Promise<object>} [ports.callMcpTool] - browser probe.
 * @param {object} [ports.logger] - `ctx.logger`, or a silent stand-in.
 * @param {() => number} [ports.now] - clock, injectable for tests.
 * @param {object} [ports.config] - overrides for {@link DEFAULTS}.
 * @param {readonly object[]} [ports.providers] - provider definitions.
 * @returns {object} the broker's operations, one per model-facing tool.
 */
export function createBroker(ports) {
  const config = { ...DEFAULTS, ...(ports.config ?? {}) }
  const providers = indexProviders(ports.providers ?? PROVIDERS)
  const now = ports.now ?? (() => Date.now())
  const logger = ports.logger ?? { info() {}, warn() {} }
  // Injectable so a test can drive the polling loop without real waiting: the
  // RFC 8628 interval is seconds of wall clock, which no test should have to
  // spend. Production passes nothing and gets the real abortable sleep.
  const sleep = ports.sleep ?? abortableSleep
  const credentials = ports.credentials
  if (credentials === undefined) {
    throw new CredentialBrokerError(
      '[credential: the harness credential store (ctx.credentials) is not mounted; brokering cannot store or mount anything]',
      'NO_STORE',
    )
  }

  /**
   * Live and recently-settled flows, newest last, keyed by agent identity so a
   * status or revoke call can only ever see its own agent's flows.
   * @type {Map<string, object[]>}
   */
  const flows = new Map()

  /** Record one flow against its agent. */
  function trackFlow(flow) {
    const list = flows.get(flow.agentId) ?? []
    list.push(flow)
    flows.set(flow.agentId, list)
  }

  /** Drop settled flows that a status call has already reported. */
  function pruneFlows(agentId) {
    const list = flows.get(agentId)
    if (list === undefined) return
    const kept = list.filter((flow) => flow.state === 'waiting' || flow.reported !== true)
    if (kept.length === 0) flows.delete(agentId)
    else flows.set(agentId, kept)
  }

  /** Every flow this agent can currently see, live ones first. */
  function flowsFor(agentId) {
    return flows.get(agentId) ?? []
  }

  // ── record access ─────────────────────────────────────────────────────────

  /**
   * Read one envelope, refusing to interpret a record this plugin does not own.
   * @param {string} key - record key.
   * @returns {Promise<object | undefined>} the envelope, or undefined when absent.
   */
  async function readEnvelope(key) {
    const record = await credentials.readRecord(key)
    if (record === undefined) return undefined
    if (record.kind !== 'grant') {
      throw refuse(
        'BAD_RECORD',
        `the record ${key} exists but is a "${record.kind}", not a grant; refusing to reinterpret it`,
      )
    }
    const payload = record.payload
    if (payload === null || typeof payload !== 'object' || payload.v !== ENVELOPE_VERSION) {
      throw refuse(
        'BAD_ENVELOPE',
        `the record ${key} carries an envelope this broker does not understand; refusing to read it`,
      )
    }
    return payload
  }

  /**
   * Serialized read-modify-write of one record, through `modifyRecord` — the
   * seam's only write path, and the one that makes a concurrent write safe.
   * @param {string} key - record key.
   * @param {(envelope: object) => object | undefined} mutate - returns the replacement envelope.
   * @returns {Promise<void>} resolves once committed (or declined).
   */
  async function writeEnvelope(key, mutate) {
    await credentials.modifyRecord(key, async (current) => {
      let envelope
      if (current === undefined) {
        envelope = { v: ENVELOPE_VERSION, entries: {} }
      } else {
        if (current.kind !== 'grant') {
          throw refuse('BAD_RECORD', `the record ${key} is a "${current.kind}", not a grant`)
        }
        envelope = current.payload
        if (envelope === null || typeof envelope !== 'object' || envelope.v !== ENVELOPE_VERSION) {
          throw refuse('BAD_ENVELOPE', `the record ${key} carries an unreadable envelope`)
        }
      }
      const replacement = mutate(envelope)
      if (replacement === undefined) return undefined
      assertJsonSafe('entries', replacement)
      return { kind: 'grant', payload: replacement }
    })
  }

  /** The empty envelope for one provider. */
  function emptyEnvelope(providerId) {
    return { v: ENVELOPE_VERSION, provider: providerId, entries: {} }
  }

  // ── scope validation ──────────────────────────────────────────────────────

  /**
   * Validate one structured request against the provider's CLOSED vocabulary,
   * before anything is prompted or obtained. This is the gate that makes scope
   * creep a validation error rather than a negotiation: a permission outside the
   * provider's declared set, a missing required resource, or an account-wide
   * request for a resource-scoped provider is refused here, and no human is
   * asked.
   *
   * @param {object} provider - the provider definition.
   * @param {object} args - the caller's request.
   * @returns {{resource: string | undefined, permissions: string[]}} the validated scope.
   */
  function validateScope(provider, args) {
    const vocabulary = provider.permissions ?? {}
    const requested = args.permissions
    let permissions
    if (requested === undefined) {
      permissions = [...(provider.defaultPermissions ?? [])]
    } else {
      if (!Array.isArray(requested) || requested.length === 0) {
        throw refuse(
          'BAD_SCOPE',
          `"permissions" must be a non-empty array for ${provider.id}; omit it to use the narrowest default (${(provider.defaultPermissions ?? []).join(', ') || 'none'})`,
        )
      }
      permissions = [...new Set(requested)]
    }
    for (const permission of permissions) {
      if (typeof permission !== 'string' || !Object.hasOwn(vocabulary, permission)) {
        throw refuse(
          'UNKNOWN_PERMISSION',
          `${provider.id} has no permission ${JSON.stringify(permission)}. Requestable permissions are: ${Object.keys(vocabulary).sort().join(', ')}`,
        )
      }
    }
    const resource = args.resource
    if (provider.resourceScoped === true) {
      if (typeof resource !== 'string' || resource.trim().length === 0) {
        throw refuse(
          'RESOURCE_REQUIRED',
          `${provider.id} is scoped per resource; "resource" is required (for example an owner/name pair)`,
        )
      }
      return { resource: resource.trim(), permissions }
    }
    if (resource !== undefined) {
      throw refuse(
        'RESOURCE_UNSUPPORTED',
        `${provider.id} cannot narrow a credential to one resource; its access is account-wide within the requested permissions. Omit "resource"`,
      )
    }
    // `null`, never `undefined`: the store refuses a payload it cannot read back,
    // and `undefined` is exactly the value JSON silently drops.
    return { resource: null, permissions }
  }

  /** Whether `have` already covers `want` (set containment, order-insensitive). */
  function covers(have, want) {
    const set = new Set(have)
    return want.every((permission) => set.has(permission))
  }

  // ── the approval prompt ───────────────────────────────────────────────────

  /** Render a duration for the prompt in words a non-expert reads correctly. */
  function describeLifetime(lifetime) {
    if (lifetime === 'durable') return 'kept for the token cache — a future session must still ask you again'
    if (lifetime === 'this-task') return 'until this task ends (about 2 hours at most)'
    return 'until this session ends (about 12 hours at most)'
  }

  /**
   * Compose the approval prompt text.
   *
   * This is generated by the broker from the validated scope, NOT from the
   * model's prose, and that is the point: the permission list, the lifetime and
   * the resource are the broker's own rendering of what will actually be
   * granted, so model text can never impersonate the scope display. The caller's
   * `purpose` sentence is quoted and attributed, so the human knows which part is
   * the agent's claim.
   *
   * @param {object} params - the validated request plus prompt context.
   * @returns {string} the exact text the human reads and approves.
   */
  function composePrompt(params) {
    const { provider, scope, lifetime, purpose, agentLabel, reuse, cache, existingRef } = params
    const vocabulary = provider.permissions ?? {}
    const lines = []
    lines.push(`Credential request: ${provider.label}`)
    lines.push('')
    lines.push(`  What        ${provider.summary ?? `A ${provider.label} credential.`}`)
    if (provider.source === 'ref') {
      lines.push(
        `  Access      ${existingRef} — the token you already stored for ${provider.label}.`,
      )
      lines.push(
        '              The broker cannot narrow a token it did not mint: this grants whatever',
      )
      lines.push('              access you gave that token in the provider\'s own settings.')
    } else if (reuse === true) {
      lines.push(`  Access      ${scope.permissions.join(', ')}`)
      lines.push(
        `              Reusing the ${provider.label} token you approved on ${cache.grantedAtLabel} —`,
      )
      lines.push('              no new browser step is needed. Its scope already covers this request.')
    } else {
      for (const permission of scope.permissions) {
        const entry = vocabulary[permission]
        const flag = entry?.dangerous === true ? '  ⚠ WIDE' : ''
        lines.push(`  Access      ${permission}${flag}`)
        lines.push(`              ${entry?.description ?? 'No description declared.'}`)
      }
    }
    // `null` and `undefined` both mean "no resource", and neither is a value a
    // human should ever read: an absent resource must read as the honest sentence
    // below, never as the literal word for emptiness. (`validateScope` returns
    // `null` because the credential store cannot round-trip `undefined`, so the
    // prompt has to handle both.)
    const hasResource = scope.resource !== undefined && scope.resource !== null
    if (hasResource) lines.push(`  Limited to  ${scope.resource}`)
    else if (provider.source !== 'ref') {
      lines.push('  Limited to  nothing — this access is account-wide for the')
      lines.push('              permissions listed above, across everything you can already reach.')
    }
    lines.push(`  Lasts       ${describeLifetime(lifetime)}`)
    lines.push(
      `  How         ${provider.source === 'device' ? (reuse === true ? 'no browser step — reuse the approved token' : 'you approve a one-time code in your own browser (GitHub device flow)') : 'mount the token you already stored'}`,
    )
    lines.push(`  For agent   ${agentLabel}`)
    lines.push('')
    lines.push(`  The agent's stated reason, quoted: "${purpose}"`)
    lines.push('')
    lines.push('Approving lets THAT AGENT ONLY use this credential, for the access listed above.')
    lines.push('The value never enters the chat transcript. You can revoke it at any time with')
    lines.push('credential_revoke, and deny it here with no effect on anything else.')
    if (reuse !== true && provider.source === 'device') {
      lines.push('')
      lines.push('After you approve, the agent will show you a code to enter on the provider\'s site.')
      lines.push('Approving here sanctions the request; the provider still asks you separately.')
    }
    return lines.join('\n')
  }

  // ── credential acquisition ────────────────────────────────────────────────

  /**
   * Run one RFC 8628 device authorization to completion.
   *
   * The failure modes are the protocol's own, each handled explicitly rather than
   * collapsed into a generic error: `authorization_pending` keeps polling,
   * `slow_down` widens the interval, `expired_token`, `access_denied` and a
   * never-answering user are distinct terminal outcomes with distinct text.
   *
   * @param {object} params - the provider, its native scopes, and the poll controls.
   * @returns {Promise<{ok: boolean, code?: string, detail: string, token?: object}>} the outcome.
   */
  async function pollDeviceFlow(params) {
    const { provider, nativeScopes, intervalSeeded, deadline, signal } = params
    const device = provider.device
    const headers = { ...(device.headers ?? {}), 'Content-Type': 'application/x-www-form-urlencoded' }
    let interval = Math.max(config.defaultPollIntervalMs, intervalSeeded)
    for (;;) {
      await sleep(interval, signal)
      if (signal?.aborted === true) return { ok: false, code: 'ABORTED', detail: 'the flow was cancelled' }
      if (now() >= deadline) {
        return { ok: false, code: 'EXPIRED', detail: 'the provider\'s code expired before it was approved' }
      }
      let body
      try {
        const response = await ports.fetchImpl(device.endpoints.token, {
          method: 'POST',
          headers,
          body: new URLSearchParams({
            client_id: device.clientId,
            device_code: params.deviceCode,
            grant_type: device.grantType,
          }),
        })
        body = await response.json()
      } catch (error) {
        return {
          ok: false,
          code: 'NETWORK',
          detail: `the token endpoint could not be reached: ${error?.message ?? String(error)}`,
        }
      }
      // A withdrawal can land while this response is in flight. Without this
      // check the token would be committed after the agent already revoked, which
      // is exactly the race `credential_revoke` exists to close.
      if (signal?.aborted === true) {
        return { ok: false, code: 'ABORTED', detail: 'the flow was cancelled' }
      }
      if (typeof body?.access_token === 'string' && body.access_token.length > 0) {
        return {
          ok: true,
          detail: `authorized with scope "${body.scope ?? nativeScopes.join(' ')}"`,
          token: {
            value: body.access_token,
            type: typeof body.token_type === 'string' ? body.token_type : 'bearer',
            grantedScope: typeof body.scope === 'string' ? body.scope : nativeScopes.join(' '),
          },
        }
      }
      switch (body?.error) {
        case 'authorization_pending':
          break
        case 'slow_down':
          // RFC 8628 §3.5: increase the interval by 5 seconds on every slow_down.
          interval += config.slowDownIncrementMs
          break
        case 'expired_token':
          return { ok: false, code: 'EXPIRED', detail: 'the device code expired before it was approved' }
        case 'access_denied':
          return { ok: false, code: 'DENIED', detail: 'the request was denied in the browser' }
        case 'incorrect_device_code':
          return { ok: false, code: 'BAD_DEVICE_CODE', detail: 'the provider rejected the device code' }
        case 'unsupported_grant_type':
        case 'incorrect_client_credentials':
          return {
            ok: false,
            code: 'BAD_CONFIG',
            detail: `the provider rejected the client configuration: ${body.error_description ?? body.error}`,
          }
        default:
          return {
            ok: false,
            code: 'PROTOCOL',
            detail: `the provider returned an unrecognised response: ${JSON.stringify(body?.error ?? body)}`,
          }
      }
    }
  }

  /**
   * Step 1 of RFC 8628 §3.1/§3.2: ask the provider for a device code and the
   * verification URI the human must visit. Shared by the agent-initiated flow
   * (`startDeviceFlow`) and the surface-initiated one (`cacheFromFlow`), so the
   * two cannot drift on the protocol's request shape.
   * @param {object} provider - the provider definition.
   * @param {string[]} nativeScopes - the provider-native scope tokens.
   * @returns {Promise<object>} the provider's device-authorization response.
   */
  async function requestDeviceCode(provider, nativeScopes) {
    const device = provider.device
    const headers = { ...(device.headers ?? {}), 'Content-Type': 'application/x-www-form-urlencoded' }
    let start
    try {
      const response = await ports.fetchImpl(device.endpoints.deviceAuthorization, {
        method: 'POST',
        headers,
        body: new URLSearchParams({
          client_id: device.clientId,
          scope: nativeScopes.join(device.scopeSeparator ?? ' '),
        }),
      })
      start = await response.json()
    } catch (error) {
      throw refuse(
        'NETWORK',
        `could not reach ${provider.label} to start the device flow: ${error?.message ?? String(error)}`,
      )
    }
    if (typeof start?.device_code !== 'string' || typeof start?.user_code !== 'string') {
      throw refuse(
        'BAD_CONFIG',
        `${provider.label} refused to start a device flow: ${start?.error_description ?? start?.error ?? 'no device code in the response'}`,
      )
    }
    return start
  }

  /**
   * Ask the provider for a device code and start polling for its token.
   * @param {object} params - provider, native scopes, and the flow's identity.
   * @returns {Promise<object>} the flow record to track, with the user code to relay.
   */
  async function startDeviceFlow(params) {
    const { provider, nativeScopes, signal } = params
    const device = provider.device
    const start = await requestDeviceCode(provider, nativeScopes)
    const expiresInMs = Number.isFinite(start.expires_in) ? Number(start.expires_in) * 1000 : config.devicePollCeilingMs
    const deadline = now() + Math.min(expiresInMs, config.devicePollCeilingMs)
    const flow = {
      flowId: `${provider.id}-${(flowCounter += 1).toString(36)}`,
      provider: provider.id,
      agentId: params.agentId,
      sessionId: params.sessionId,
      purpose: params.purpose,
      lifetime: params.lifetime,
      scope: params.scope,
      method: 'device',
      userCode: start.user_code,
      verificationUri: start.verification_uri ?? device.verificationUri,
      state: 'waiting',
      startedAt: now(),
      expiresAt: deadline,
      detail: 'waiting for the code to be entered in the browser',
    }
    trackFlow(flow)

    const controller = new AbortController()
    if (signal !== undefined) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', () => controller.abort(), { once: true })
    }

    const finish = async () => {
      if (flow.state !== 'waiting') return { status: 'failed', detail: 'the flow had already been withdrawn' }
      const outcome = await pollDeviceFlow({
        provider,
        nativeScopes,
        intervalSeeded: Number.isFinite(start.interval) ? Number(start.interval) * 1000 : 0,
        deviceCode: start.device_code,
        deadline,
        signal: controller.signal,
      })
      if (!outcome.ok) {
        flow.state = outcome.code === 'DENIED' ? 'denied' : 'failed'
        flow.detail = outcome.detail
        logger.info('[credential-broker] %s device flow for %s ended: %s', provider.id, params.agentId, outcome.detail)
        return { status: 'failed', detail: `failed: ${outcome.detail}` }
      }
      await commitGrant({
        provider,
        scope: params.scope,
        purpose: params.purpose,
        lifetime: params.lifetime,
        agentId: params.agentId,
        sessionId: params.sessionId,
        approvalId: params.approvalId,
        approvalReason: params.approvalReason,
        method: 'device',
        token: outcome.token,
      })
      flow.state = 'granted'
      flow.detail = outcome.detail
      logger.info('[credential-broker] granted %s to agent %s', provider.id, params.agentId)
      return { status: 'completed', detail: `${provider.label} credential is live` }
    }

    const done = finish()
    flow.cancel = () => controller.abort()
    return { flow, done }
  }

  /**
   * Write the acquired credential as an agent-bound grant, and (when requested)
   * into the durable token cache as well.
   * @param {object} grant - the validated, approved grant.
   * @returns {Promise<void>} resolves once both writes are committed.
   */
  async function commitGrant(grant) {
    const holder = await holderDigest(grant.agentId)
    const expiresAt =
      grant.lifetime === 'durable'
        ? null
        : now() + (grant.lifetime === 'this-task' ? config.taskTtlMs : config.sessionTtlMs)
    const entry = {
      agentId: String(grant.agentId),
      sessionId: String(grant.sessionId),
      scope: grant.scope,
      purpose: grant.purpose,
      lifetime: grant.lifetime,
      grantedAt: now(),
      expiresAt,
      method: grant.method,
      approvalId: grant.approvalId,
      approvalReason: grant.approvalReason,
      source: grant.source ?? 'token',
      mount: grant.provider.mount,
      ...(grant.source === 'ref' ? { ref: grant.ref } : {}),
      ...(grant.token !== undefined ? { token: grant.token } : {}),
    }
    await writeEnvelope(grantKey(grant.provider.id, holder), (envelope) => {
      const next = { ...emptyEnvelope(grant.provider.id), ...envelope }
      next.entries = { ...next.entries, [entry.agentId]: entry }
      return next
    })
    if (grant.lifetime === 'durable' && grant.token !== undefined) {
      await writeEnvelope(cacheKey(grant.provider.id), (envelope) => {
        const next = { ...emptyEnvelope(grant.provider.id), ...envelope }
        next.entries = {
          ...next.entries,
          cache: { token: grant.token, scope: grant.scope, grantedAt: now(), approvalId: grant.approvalId, approvalReason: grant.approvalReason },
        }
        return next
      })
    }
  }

  /**
   * The grant usable by one agent for one provider right now, if any.
   * @param {object} provider - the provider definition.
   * @param {string} agentId - the executing agent's id.
   * @param {string} sessionId - the executing agent's session id.
   * @returns {Promise<{entry: object, key: string} | undefined>} the live grant.
   */
  async function findGrant(provider, agentId, sessionId) {
    const holder = await holderDigest(agentId)
    const key = grantKey(provider.id, holder)
    const envelope = await readEnvelope(key)
    const entry = envelope?.entries?.[String(agentId)]
    if (entry === undefined) return undefined
    if (entry.expiresAt !== null && entry.expiresAt <= now()) return undefined
    // Every grant is bound to its session as well as its agent — `durable`
    // included. Durable buys one thing: the token stays in the cache, so a later
    // session reuses it after ITS OWN approval instead of requiring a second trip
    // through the provider's browser step. It never mounts on its own, so a
    // resume (a new session) re-arms nothing. See the module header.
    if (String(entry.sessionId) !== String(sessionId)) return undefined
    return { entry, key }
  }

  /** The durable token cache for one provider, if any. */
  async function findCache(provider) {
    const envelope = await readEnvelope(cacheKey(provider.id))
    return envelope?.entries?.cache
  }

  /** Resolve the live value behind one entry, at use time and never cached. */
  async function resolveValue(provider, entry) {
    if (entry.source === 'ref') {
      const refs = entry.ref === undefined ? (provider.ref?.refs ?? []) : [entry.ref]
      for (const name of refs) {
        if (!REF_PATTERN.test(name)) continue
        const resolved = await credentials.resolve(name)
        if (resolved !== undefined && resolved.value.length > 0) return { value: resolved.value, via: name }
      }
      throw refuse(
        'REF_ABSENT',
        `the ${provider.label} reference ${refs.join(' or ')} is not configured, so there is nothing to mount. Store it once in the harness credential store, then retry`,
      )
    }
    const value = entry.token?.value
    if (typeof value !== 'string' || value.length === 0) {
      throw refuse('NO_VALUE', `the stored ${provider.label} grant carries no usable value; request a new one`)
    }
    return { value, via: entry.source ?? 'token' }
  }

  // ── surface-initiated acquisition ─────────────────────────────────────────

  /**
   * Obtain a provider token on behalf of a HUMAN at a configuration surface,
   * and record it as the durable token cache.
   *
   * This is the additive half of the design: when `ctx.authorization` is mounted,
   * the broker registers a flow per device provider so the same dance can be
   * started from a settings page, with that page rendering the notices. It writes
   * the CACHE and never an agent-bound grant, because no agent asked — the human
   * did. A later agent request then finds the cache and, after its own approval,
   * reuses the token without a second browser step.
   *
   * @param {object} params - provider, native scopes, the notice sink, and a signal.
   * @returns {Promise<object>} the obtained token.
   */
  async function cacheFromFlow(params) {
    const { provider, nativeScopes, notify, signal } = params
    const start = await requestDeviceCode(provider, nativeScopes)
    const expiresInMs = Number.isFinite(start.expires_in) ? Number(start.expires_in) * 1000 : config.devicePollCeilingMs
    const deadline = now() + Math.min(expiresInMs, config.devicePollCeilingMs)
    notify({
      message: `Open ${start.verification_uri ?? provider.device.verificationUri} and enter this code to authorize ${provider.label}.`,
      url: start.verification_uri ?? provider.device.verificationUri,
      code: start.user_code,
    })
    const outcome = await pollDeviceFlow({
      provider,
      nativeScopes,
      intervalSeeded: Number.isFinite(start.interval) ? Number(start.interval) * 1000 : 0,
      deviceCode: start.device_code,
      deadline,
      signal,
    })
    if (!outcome.ok) throw refuse(outcome.code ?? 'FLOW_FAILED', `${provider.label} authorization failed: ${outcome.detail}`)
    const scope = { resource: null, permissions: [...(provider.defaultPermissions ?? [])] }
    await writeEnvelope(cacheKey(provider.id), (envelope) => {
      const next = { ...emptyEnvelope(provider.id), ...envelope }
      next.entries = {
        ...next.entries,
        cache: {
          token: outcome.token,
          scope,
          grantedAt: now(),
          approvalId: 'authorization-surface',
          approvalReason: `Approved interactively at a configuration surface for ${provider.label}.`,
        },
      }
      return next
    })
    logger.info('[credential-broker] cached a %s token obtained at a configuration surface', provider.id)
    return outcome.token
  }

  // ── model-facing projections ──────────────────────────────────────────────

  /**
   * The ONLY shape in which a grant is ever shown to a model. A whitelist, not a
   * blacklist: a field added to the stored entry later cannot leak here by
   * omission, which is the property a test pins.
   * @param {object} entry - the stored grant entry.
   * @param {string} providerId - the provider the entry belongs to.
   * @returns {object} the value-free public view.
   */
  function publicGrant(entry, providerId) {
    return {
      provider: providerId,
      scope: { resource: entry.scope.resource ?? null, permissions: [...entry.scope.permissions] },
      purpose: entry.purpose,
      lifetime: entry.lifetime,
      grantedAt: entry.grantedAt,
      expiresAt: entry.expiresAt,
      method: entry.method,
      source: entry.source ?? 'token',
      state: entry.expiresAt !== null && entry.expiresAt <= now() ? 'expired' : 'live',
      mountEnvVar: entry.mount?.envVar ?? null,
      approvalId: entry.approvalId ?? null,
    }
  }

  // ── tool bodies ───────────────────────────────────────────────────────────

  /**
   * `credential_request`: validate, ask the human, then obtain.
   * @param {object} args - the validated tool arguments.
   * @param {object} exec - the tool execution context.
   * @returns {Promise<object>} the model-facing outcome.
   */
  async function request(args, exec) {
    const provider = providers.get(args?.provider)
    if (provider === undefined) {
      throw refuse(
        'UNKNOWN_PROVIDER',
        `no provider named ${JSON.stringify(args?.provider)}. Available providers: ${[...providers.keys()].join(', ')}`,
      )
    }
    const agent = exec?.agent
    if (agent === undefined) {
      throw refuse('NO_AGENT', 'this request has no requesting agent, so no human could be asked on its behalf')
    }
    const purpose = typeof args?.purpose === 'string' ? args.purpose.trim() : ''
    if (purpose.length === 0) {
      throw refuse('NO_PURPOSE', 'a non-empty "purpose" is required: the human approving this reads it to decide. State in one sentence what the credential is for')
    }
    if (purpose.length > 400) {
      throw refuse('PURPOSE_TOO_LONG', 'keep "purpose" to one sentence (400 characters at most); it is shown to the human inside the approval prompt')
    }
    if (provider.source === 'browser') {
      throw refuse(
        'BROWSER_ONLY',
        `${provider.label} has no credential this broker can obtain. Use credential_status with checkBrowser to learn whether the browser profile is logged in, and ask the user to log in if it is not`,
      )
    }

    const lifetime = args?.lifetime ?? 'this-session'
    if (!['this-session', 'this-task', 'durable'].includes(lifetime)) {
      throw refuse('BAD_LIFETIME', `"lifetime" must be one of this-session, this-task, durable (got ${JSON.stringify(lifetime)})`)
    }
    const scope = validateScope(provider, args ?? {})
    const session = agent.session
    const sessionId = session?.header?.id ?? 'unknown'
    const agentId = agent.id

    // A reference-backed grant can only deliver something if the reference
    // exists, so settle that BEFORE asking: prompting a human for something the
    // broker already knows it cannot deliver wastes their attention and teaches
    // them the prompt is not load-bearing.
    const preResolvedRef = provider.source === 'ref' ? (await resolveValue(provider, { source: 'ref' })).via : undefined

    // Fail closed BEFORE prompting when the session cannot sanction anything. A
    // `never` policy rejects every ask deterministically, so raising a doomed
    // prompt would only add noise to the audit log; the distinct message matters
    // more than the ceremony, and there is no weaker fallback path below.
    const policy = ports.approvalPolicy?.(session) ?? 'ask'
    if (policy === 'never') {
      throw refuse(
        'APPROVALS_DISABLED',
        `approval prompts are disabled in this session, so a credential cannot be sanctioned and this request is refused. Nothing was obtained and nothing was stored. Ask the user to enable approvals (a permission preset other than danger-full-access) if this credential is genuinely needed`,
      )
    }
    if (ports.approvalRequest === undefined) {
      throw refuse('NO_APPROVAL', 'no approval channel is available in this composition, so this request fails closed rather than obtaining a credential unsanctioned')
    }

    // Can an already-approved durable token cover this? Only if its scope does —
    // which is what stops a cache from becoming a route to wider access.
    const cache = provider.source === 'device' ? await findCache(provider) : undefined
    const reuse = cache !== undefined && covers(cache.scope?.permissions ?? [], scope.permissions)

    const nativeScopes =
      provider.source === 'device'
        ? scope.permissions.map((permission) => provider.permissions[permission].native).flat()
        : []

    const prompt = composePrompt({
      provider,
      scope,
      lifetime,
      purpose,
      agentLabel: `THIS agent only (identity ${String(agentId).slice(0, 12)}…)`,
      reuse,
      cache:
        cache === undefined
          ? undefined
          : { grantedAtLabel: new Date(cache.grantedAt).toISOString().slice(0, 10) },
      existingRef: provider.ref?.refs?.[0] ?? 'the stored reference',
    })

    const outcome = await ports.approvalRequest({
      agent,
      toolName: 'credential_request',
      callId: exec.callId,
      reason: prompt,
      signal: exec.signal,
    })
    // Every non-grant maps to its own verbatim refusal; nothing proceeds.
    if (outcome === 'rejected') {
      if (policy === 'never') {
        throw refuse('APPROVALS_DISABLED', 'approval prompts are disabled in this session; the request was rejected automatically and nothing was obtained')
      }
      throw refuse('DENIED', `the user denied this ${provider.label} credential request. Nothing was obtained. Do not retry the same request; ask what they would prefer instead`)
    }
    if (outcome === 'cancelled') throw refuse('CANCELLED', 'the request was cancelled before a decision was made; nothing was obtained')
    if (outcome !== 'allowed-once') {
      throw refuse('UNAVAILABLE', 'no approval answerer was available, so the request failed closed and nothing was obtained')
    }

    // ── approved ────────────────────────────────────────────────────────────
    if (provider.source === 'ref') {
      // A reference-backed grant is a HANDLE, never a copy: the value is resolved
      // again at each execution (per-operation resolution, as the seam requires),
      // and this record only remembers which reference to read.
      await commitGrant({
        provider,
        scope,
        purpose,
        lifetime,
        agentId,
        sessionId,
        approvalId: String(exec.callId),
        approvalReason: prompt,
        method: 'ref',
        source: 'ref',
        ref: preResolvedRef,
      })
      return {
        status: 'granted',
        provider: provider.id,
        detail: `A ${provider.label} grant is now live for this agent, mounted from ${preResolvedRef}.`,
        scope: { resource: null, permissions: scope.permissions },
        lifetime,
        expiresAt: lifetime === 'durable' ? null : now() + (lifetime === 'this-task' ? config.taskTtlMs : config.sessionTtlMs),
        nextStep: `Run a command with it: credential_exec({ provider: "${provider.id}", command: "..." }). The value is injected as $${provider.mount?.envVar ?? 'the provider env var'} and never shown to you.`,
      }
    }

    if (reuse === true) {
      // Approved reuse of an already-minted token: no second browser step.
      await commitGrant({
        provider,
        scope,
        purpose,
        lifetime,
        agentId,
        sessionId,
        approvalId: String(exec.callId),
        approvalReason: prompt,
        method: 'device',
        token: cache.token,
      })
      return {
        status: 'granted',
        provider: provider.id,
        detail: `Reused the ${provider.label} token you approved on ${new Date(cache.grantedAt).toISOString().slice(0, 10)}; no new browser step was needed.`,
        scope: { resource: null, permissions: scope.permissions },
        lifetime,
        expiresAt: lifetime === 'durable' ? null : now() + (lifetime === 'this-task' ? config.taskTtlMs : config.sessionTtlMs),
        nextStep: `Run a command with it: credential_exec({ provider: "${provider.id}", command: "..." }).`,
      }
    }

    const started = await startDeviceFlow({
      provider,
      nativeScopes,
      scope,
      purpose,
      lifetime,
      agentId,
      sessionId,
      approvalId: String(exec.callId),
      approvalReason: prompt,
      signal: exec.signal,
    })

    // Poll in the background as an agent-owned job, so nothing blocks the turn
    // and nothing busy-loops. The identifier the human needs rides THIS result,
    // because chat is the only channel available when the user is remote.
    let jobId = null
    if (ports.jobs !== undefined) {
      try {
        jobId = startFlowJob({ provider, flow: started.flow, done: started.done, agent })
      } catch (error) {
        logger.warn('[credential-broker] could not register the polling job: %s', error?.message ?? String(error))
      }
    } else {
      logger.warn('[credential-broker] no job registry is mounted; the device flow polls detached and the outcome must be collected with credential_status')
    }
    started.flow.jobId = jobId

    return {
      status: 'pending',
      provider: provider.id,
      detail: `Waiting for you to authorize on ${provider.label}. Nothing is stored until the code is entered.`,
      flowId: started.flow.flowId,
      userCode: started.flow.userCode,
      verificationUri: started.flow.verificationUri,
      expiresAt: started.flow.expiresAt,
      jobId,
      scope: { resource: null, permissions: scope.permissions },
      nextStep: `Tell the user, in your reply, to open ${started.flow.verificationUri} and enter the code ${started.flow.userCode}. Then call credential_status({ provider: "${provider.id}" }) to collect the outcome.`,
    }
  }

  /**
   * Start an agent-owned background job that polls until the flow settles.
   * @param {object} params - provider, flow, and the polling promise.
   * @returns {string} the job id.
   */
  function startFlowJob(params) {
    const { provider, flow, done, agent } = params
    return ports.jobs.start({
      kind: 'credential',
      label: `${provider.label} device authorization`,
      owner: agent,
      outputLimitBytes: 2048,
      run() {
        return {
          cancel() {
            flow.cancel?.()
          },
          done: done.then(
            (settlement) => ({ status: settlement.status ?? 'completed', detail: settlement.detail }),
            (error) => ({ status: 'failed', detail: error?.message ?? String(error) }),
          ),
          readOutput() {
            return `${provider.label}: ${flow.detail ?? 'waiting'}\n`
          },
        }
      },
    })
  }

  /**
   * `credential_status`: what this agent holds, and what is still pending.
   * Reports only the CALLING agent's grants and flows — a sibling, a parent or a
   * child is never visible here, which is the same rule the mount path enforces.
   * @param {object} args - the tool arguments.
   * @param {object} exec - the tool execution context.
   * @returns {Promise<object>} the value-free status.
   */
  async function status(args, exec) {
    const agent = exec?.agent
    if (agent === undefined) throw refuse('NO_AGENT', 'this call has no agent identity to report on')
    const agentId = agent.id
    const sessionId = agent.session?.header?.id ?? 'unknown'
    const only = args?.provider === undefined ? undefined : String(args.provider)
    if (only !== undefined && !providers.has(only)) {
      throw refuse('UNKNOWN_PROVIDER', `no provider named ${JSON.stringify(only)}`)
    }

    const requested = only === undefined ? [...providers.values()] : [providers.get(only)]
    const grants = []
    const absent = []
    for (const provider of requested) {
      const found = await findGrant(provider, agentId, sessionId)
      if (found === undefined) {
        absent.push(provider.id)
        continue
      }
      grants.push(publicGrant(found.entry, provider.id))
    }

    pruneFlows(agentId)
    const pending = flowsFor(agentId)
      .filter((flow) => only === undefined || flow.provider === only)
      .map((flow) => ({
        flowId: flow.flowId,
        provider: flow.provider,
        state: flow.state,
        detail: flow.detail ?? null,
        userCode: flow.state === 'waiting' ? flow.userCode : null,
        verificationUri: flow.state === 'waiting' ? flow.verificationUri : null,
        expiresAt: flow.expiresAt,
        jobId: flow.jobId ?? null,
      }))
    for (const flow of flowsFor(agentId)) {
      if (flow.state !== 'waiting') flow.reported = true
    }
    // Report-only, and it never reads a credential: the probe answers whether the
    // DSH browser profile is logged in, so an agent can branch before burning a
    // turn on a login redirect.
    const browser = args?.checkBrowser === true ? await probeBrowsers(requested, agent) : []

    return {
      grants,
      pending,
      providersWithoutGrant: absent,
      browser,
      note: 'Only this agent\'s own grants are listed. A subagent or fork has its own, and inherits none of these.',
    }
  }

  /**
   * Ask whether the shared browser profile is authenticated for each provider's
   * origin. A heuristic, not a cryptographic fact: it navigates and looks for the
   * provider's declared login indicators. It reads NO credential.
   * @param {readonly object[]} providerList - providers to probe.
   * @param {object} agent - the calling agent, so the nested browser call is dispatched under its identity.
   * @returns {Promise<object[]>} one probe result per provider that declares one.
   */
  async function probeBrowsers(providerList, agent) {
    const results = []
    for (const provider of providerList) {
      const probe = provider.browserProbe
      if (probe === undefined) continue
      if (ports.callMcpTool === undefined) {
        results.push({ provider: provider.id, state: 'unknown', detail: 'no browser tools are available in this composition' })
        continue
      }
      try {
        const navigated = await ports.callMcpTool('browser_navigate', { url: probe.url }, agent)
        const text = JSON.stringify(navigated ?? '')
        const needsLogin = (probe.loginIndicators ?? []).some((indicator) => text.includes(indicator))
        results.push({
          provider: provider.id,
          state: needsLogin ? 'needs-login' : 'authenticated',
          detail: needsLogin
            ? `the profile was sent to a login page for ${provider.origin}; ask the user to log in once in the DSH browser window, then re-check`
            : `the profile reached ${probe.url} without a login redirect`,
          url: probe.url,
        })
      } catch (error) {
        results.push({ provider: provider.id, state: 'unknown', detail: `the probe failed: ${error?.message ?? String(error)}` })
      }
    }
    return results
  }

  /**
   * `credential_revoke`: drop this agent's grant, and optionally the durable
   * token cache behind it.
   * @param {object} args - the tool arguments.
   * @param {object} exec - the tool execution context.
   * @returns {Promise<object>} what was removed.
   */
  async function revoke(args, exec) {
    const agent = exec?.agent
    if (agent === undefined) throw refuse('NO_AGENT', 'this call has no agent identity, so there is nothing to revoke on its behalf')
    const provider = providers.get(args?.provider)
    if (provider === undefined) throw refuse('UNKNOWN_PROVIDER', `no provider named ${JSON.stringify(args?.provider)}`)
    const agentId = agent.id
    const holder = await holderDigest(agentId)
    const key = grantKey(provider.id, holder)

    // Withdraw any in-flight flow first: a pending authorization must not be able
    // to land a grant after the agent has revoked.
    const removedFlows = []
    for (const flow of flowsFor(agentId)) {
      if (flow.provider !== provider.id || flow.state !== 'waiting') continue
      flow.cancel?.()
      flow.state = 'failed'
      flow.detail = 'cancelled by credential_revoke'
      removedFlows.push(flow.flowId)
    }
    pruneFlows(agentId)

    const envelope = await readEnvelope(key)
    const existed = envelope?.entries?.[String(agentId)] !== undefined
    if (existed) {
      const cacheToKeep = args?.all === true ? undefined : await findCache(provider)
      await credentials.deleteRecord(key)
      if (args?.all === true) {
        await credentials.deleteRecord(cacheKey(provider.id))
      } else if (cacheToKeep !== undefined) {
        // The durable cache survives a grant revoke by default; state that plainly.
        void cacheToKeep
      }
    } else if (args?.all === true) {
      await credentials.deleteRecord(cacheKey(provider.id))
    }

    const revokeEndpoint = provider.device?.endpoints?.revoke
    return {
      revoked: existed,
      provider: provider.id,
      cancelledFlows: removedFlows,
      durableCacheCleared: args?.all === true,
      issuerNotified: false,
      detail:
        revokeEndpoint === null || revokeEndpoint === undefined
          ? `${provider.label} revocation is local only: this forgets the credential here. It does not tell ${provider.label}, so the credential remains valid at the provider until it expires or you revoke it yourself on ${provider.origin}.`
          : `${provider.label} supports server-side revocation; the broker did not call it (unimplemented for this provider). The credential remains valid at the provider until you revoke it on ${provider.origin}.`,
      ...(existed
        ? {}
        : { note: `This agent held no ${provider.label} grant.${args?.all === true ? ' The durable token cache was cleared.' : ''}` }),
    }
  }

  /**
   * `credential_exec`: run one command with the granted credential injected into
   * that child process only, and destroy the value in its output.
   * @param {object} args - the tool arguments.
   * @param {object} exec - the tool execution context.
   * @returns {Promise<object>} the redacted outcome.
   */
  async function execWithCredential(args, exec) {
    const provider = providers.get(args?.provider)
    if (provider === undefined) throw refuse('UNKNOWN_PROVIDER', `no provider named ${JSON.stringify(args?.provider)}`)
    const agent = exec?.agent
    if (agent === undefined) throw refuse('NO_AGENT', 'this call has no agent identity, so no grant can be resolved')
    const command = typeof args?.command === 'string' ? args.command : ''
    if (command.trim().length === 0) throw refuse('NO_COMMAND', 'a non-empty "command" is required')
    if (ports.shell === undefined) throw refuse('NO_SHELL', 'no shell executor is mounted, so a command cannot be run')

    const found = await findGrant(provider, agent.id, agent.session?.header?.id ?? 'unknown')
    if (found === undefined) {
      const expiry = await findGrant(provider, agent.id, agent.session?.header?.id ?? 'unknown')
      void expiry
      throw refuse(
        'NO_GRANT',
        `this agent holds no live ${provider.label} grant. Call credential_request first — a credential is never inherited from a parent agent, a fork, or an earlier session`,
      )
    }
    if (provider.mount?.envVar === undefined) {
      throw refuse('BAD_CONFIG', `${provider.id} declares no mount environment variable, so it cannot be injected`)
    }

    const resolved = await resolveValue(provider, found.entry)
    const redactor = createRedactor(resolved.value, provider.id)
    const spec = ports.shell.resolve({
      command,
      workdir: args?.workdir,
      timeoutMs: args?.timeoutMs ?? config.execTimeoutMs,
      env: { [provider.mount.envVar]: resolved.value },
      signal: exec.signal,
    })
    let result
    try {
      result = await ports.shell.run(spec)
    } catch (error) {
      throw refuse('EXEC_FAILED', `the command could not be run: ${error?.message ?? String(error)}`)
    }

    const stdoutScrub = redactor.scrub(result.stdout?.text ?? '')
    const stderrScrub = redactor.scrub(result.stderr?.text ?? '')
    if (stdoutScrub.safe !== true || stderrScrub.safe !== true) {
      // Fail closed: the redactor could not prove the value was destroyed, so the
      // output is withheld entirely rather than emitted with a partial leak.
      logger.warn('[credential-broker] withheld output for %s: the redactor could not prove the value was removed', provider.id)
      throw refuse(
        'REDACTION_FAILED',
        `the command's output could not be proven free of the ${provider.label} credential, so the broker withheld it entirely. The command may have run; assume its effects. Do not ask the user for the value`,
      )
    }

    return {
      provider: provider.id,
      exitCode: result.exitCode,
      timedOut: result.timedOut === true,
      aborted: result.aborted === true,
      stdout: stdoutScrub.text,
      stderr: stderrScrub.text,
      redactedOccurrences: stdoutScrub.hits + stderrScrub.hits,
      stdoutTruncated: result.stdout?.truncated === true,
      stderrTruncated: result.stderr?.truncated === true,
      mountedAs: provider.mount.envVar,
      detail:
        `Ran with ${provider.mount.envVar} injected into this one command's environment. ` +
        `The value was never shown to you and any occurrence of it in this output was replaced. ` +
        `It was not added to your ambient environment, so plain shell calls do not carry it.`,
    }
  }

  return {
    providers,
    request,
    status,
    revoke,
    exec: execWithCredential,
    cacheFromFlow,
    /** Test/teardown seam: cancel every live flow for every agent. */
    dispose() {
      for (const list of flows.values()) for (const flow of list) flow.cancel?.()
      flows.clear()
    },
    /** Test seam: the pending flows one agent can see. */
    pendingFor(agentId) {
      return flowsFor(agentId)
    },
    /** Test seam: prove a projection carries no secret. */
    assertNoSecret(text, secret) {
      return !containsAny(text, [secret])
    },
  }
}
