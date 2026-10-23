// dsh-credential-broker — the Cordis host plugin.
//
// ── What this plugin adds ───────────────────────────────────────────────────
// Four model-facing tools that turn "the agent needs a credential it does not
// have" into a sanctioned, scoped, revocable grant:
//
//   credential_request  ask the user, out of band, for a named scoped credential
//   credential_status   what THIS agent holds, and what is still pending
//   credential_revoke   drop it, and optionally the durable token cache
//   credential_exec     run one command with the value injected and output scrubbed
//
// All four are registered unconditionally, on purpose. `dsh-tools` records that
// "registration, disposal, or scoped restriction may invalidate reuse from the
// first changed schema token", so a catalog that grew a tool on the first grant
// (and lost it again on revocation or expiry) would churn the request prefix
// exactly where the harness works hardest to keep it stable. The capability gate
// that matters — may this agent spend this credential — lives in `credential_exec`
// at execution time, which is also where the sandbox family puts its real gate
// (`WIDER_MODES` is checked at execution, never baked into the schema).
//
// ── Plane ───────────────────────────────────────────────────────────────────
// HOST plane, mounted from the home patch layer, exactly like `browser-lease`.
// It must be: `credentials`, `approval`, `jobs`, `shell`, and the `tools`
// registry it registers into are all host services, and an agent-preset
// `isolate` realm would hide every one of them. A plain plugin context registers
// into the tools registry's GLOBAL layer, so preset agents see these tools —
// the same way the home patch's MCP rows reach the model.
//
// ── Reused seams (nothing here is reinvented) ───────────────────────────────
//   ctx.credentials        where a grant lives; the only place a value is stored
//   ctx.approval           the out-of-band yes/no, including the `never` policy
//   ctx.authorization      optional, additive: a settings-surface flow per provider
//   ctx.jobs               the device-flow poller, owned by the requesting agent
//   ctx.shell              one command, with the value in ITS env only
//   ctx.tools              the catalog, which is the discovery surface
//
// ── Model Experience ────────────────────────────────────────────────────────
// Four tool schemas, fixed for the life of the process. The provider enum and the
// permission enum come from the provider definitions, so a model that reads only
// the catalog cannot name a provider or an access request that does not exist.
// No credential value is ever a tool result: every projection is a whitelist, and
// a brokered command's output is scrubbed before it is returned.
//
// ── KV Cache effect ─────────────────────────────────────────────────────────
// None. Registration is unconditional and its order is fixed at apply time, so
// the schema prefix is byte-identical for the life of the process. No brokering
// state enters a request prefix.

import { createBroker } from './broker.js'
import { PROVIDERS, allPermissionNames } from './providers.js'

export const name = 'credential-broker'

// Both are HARD dependencies and both must be declared.
//
// `credentials` because without a store there is nowhere to keep a grant and
// nothing to mount. `tools` because this plugin registers into the tool registry —
// and because Cordis's guard REJECTS reading `ctx.tools` at all without declaring
// it ("cannot get property \"tools\" without inject"), which is not a nicety: an
// undeclared read throws during `apply` and takes the whole plugin tree down at
// boot. Reading an optional service has to go through `ctx.get` instead.
//
// Waiting for `tools` costs nothing: `dsh-base` mounts the registry row
// unconditionally, so it is present before any session exists.
export const inject = ['credentials', 'tools']

/** Provider ids for the request/status/revoke/exec `provider` enums. */
const PROVIDER_IDS = PROVIDERS.map((provider) => provider.id)

/** Union of every provider's permission names, for `credential_request.permissions`. */
const PERMISSION_NAMES = allPermissionNames(PROVIDERS)

/** One text block. The shape every `output.render` returns. */
function text(value) {
  return [{ type: 'text', text: value }]
}

/** Format a timestamp for a human, or leave it absent. */
function stamp(value) {
  return typeof value === 'number' ? `${new Date(value).toISOString().replace('T', ' ').slice(0, 19)}Z` : 'never'
}

/** Render one scope as a compact phrase. */
function scopePhrase(scope) {
  if (scope === undefined || scope === null) return 'unspecified'
  const parts = Array.isArray(scope.permissions) ? scope.permissions.join(', ') : ''
  return scope.resource === null || scope.resource === undefined ? parts : `${parts} on ${scope.resource}`
}

export function apply(ctx, config) {
  const logger = ctx.logger ?? { info() {}, warn() {} }

  // `ctx.get` for everything optional, so an incompletely composed deployment
  // degrades to a clear refusal instead of failing to activate. `credentials`
  // arrives through `inject`, so it is guaranteed by the time this runs.
  const jobs = ctx.get('jobs')
  const shell = ctx.get('shell')
  const approval = ctx.get('approval')

  if (typeof fetch !== 'function') {
    // A device flow is HTTP; without fetch there is no honest way to run one.
    logger.warn('[credential-broker] global fetch is unavailable; device flows will refuse rather than pretend')
  }

  /** The requesting session's effective approval policy, without raising a prompt. */
  function approvalPolicy(session) {
    if (approval === undefined) return 'ask'
    // `overrideOf` reads the session's logged `approval/policy` fold; the
    // configured default applies when the session never switched. Both are
    // public surface on `ApprovalService`, which is what lets the broker tell
    // "the user said no" apart from "this session cannot say yes at all".
    const override = approval.overrideOf?.(session)
    if (override !== undefined) return override
    return approval.config?.policy ?? 'ask'
  }

  const broker = createBroker({
    credentials: ctx.credentials,
    jobs,
    shell,
    logger,
    config: config ?? {},
    providers: PROVIDERS,
    fetchImpl:
      typeof fetch === 'function'
        ? (url, init) => fetch(url, init)
        : () => Promise.reject(new Error('fetch is unavailable in this runtime')),
    approvalPolicy,
    approvalRequest:
      approval === undefined
        ? undefined
        : (req) => approval.request(req),
    callMcpTool:
      typeof ctx.tools?.execute !== 'function'
        ? undefined
        : async (toolName, args, agent, signal) => {
            // The browser lives behind MCP tools, so a probe is a nested tool
            // dispatch under the CALLING agent's identity — which keeps the
            // browser lease and the scope filter honest.
            const result = await ctx.tools.execute({
              callId: `credential-broker-probe-${Date.now().toString(36)}`,
              name: `mcp__browser__${toolName}`,
              arguments: args,
              agent,
              signal,
            })
            return result
          },
  })

  logger.info(
    '[credential-broker] active — providers: %s; approvals: %s; jobs: %s; shell: %s',
    PROVIDER_IDS.join(', '),
    approval === undefined ? 'ABSENT (every request fails closed)' : `via ctx.approval (policy ${approval.config?.policy ?? 'ask'})`,
    jobs === undefined ? 'absent' : 'via ctx.jobs',
    shell === undefined ? 'absent' : 'via ctx.shell',
  )

  ctx.tools.register({
    name: 'credential_request',
    description:
      'Ask the user, out of band, for a scoped third-party credential you do not have (for example a GitHub token). ' +
      'This raises an approval prompt in their UI — never in this conversation — showing the provider, the exact access ' +
      'requested, how long it lasts and the reason you give. On approval the broker obtains the credential and keeps it ' +
      'in the harness credential store; YOU NEVER SEE THE VALUE. Use credential_exec to spend it. ' +
      'A refused, cancelled, unanswerable, or disabled approval obtains nothing and there is no weaker fallback: do not ' +
      'retry the same request, and never ask the user to paste a secret into chat. ' +
      'Omit "permissions" for the narrowest default; ask for wider access only when the task genuinely needs it, because ' +
      'the user sees exactly what you asked for and can deny it.',
    parameters: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: PROVIDER_IDS,
          description: 'Which provider to obtain a credential for.',
        },
        permissions: {
          type: 'array',
          items: { type: 'string', enum: PERMISSION_NAMES },
          description:
            'The access to request, from the provider\'s closed vocabulary. Omit to use the provider\'s narrowest ' +
            'default. Each permission is shown to the user with its own plain-language description, and a ' +
            'permission the provider does not define is refused before anyone is asked.',
        },
        resource: {
          type: 'string',
          description:
            'The single resource to limit the credential to, for providers that support per-resource scoping. ' +
            'Required by such a provider and refused by a provider whose access cannot be narrowed.',
        },
        purpose: {
          type: 'string',
          description:
            'One sentence, in your own words, saying what the credential is for. Shown to the user inside the approval ' +
            'prompt, quoted and attributed to you. Required: the user decides on it.',
        },
        lifetime: {
          type: 'string',
          enum: ['this-session', 'this-task', 'durable'],
          description:
            'How long the grant lasts. this-session (default) and this-task expire with a ceiling of about 12 and 2 ' +
            'hours and stop working when the session ends; durable keeps the token so a FUTURE session can reuse it ' +
            'after asking the user again (no second browser step). A durable token is never mounted on its own.',
        },
      },
      required: ['provider', 'purpose'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['granted', 'pending'] },
          provider: { type: 'string' },
          detail: { type: 'string' },
          scope: { type: 'object', additionalProperties: true },
          lifetime: { type: 'string' },
          expiresAt: {},
          flowId: { type: 'string' },
          userCode: { type: 'string' },
          verificationUri: { type: 'string' },
          jobId: {},
          nextStep: { type: 'string' },
        },
        required: ['status', 'provider', 'detail'],
        additionalProperties: true,
      },
      render(_args, value) {
        const lines = [`${value.status === 'pending' ? 'PENDING' : 'GRANTED'} — ${value.provider}`, value.detail]
        if (typeof value.userCode === 'string') {
          lines.push('', `Tell the user, in your reply: open ${value.verificationUri} and enter the code ${value.userCode}.`)
          lines.push(`This code expires at ${stamp(value.expiresAt)}.`)
          if (typeof value.flowId === 'string') lines.push(`Request id: ${value.flowId} (ask credential_status for its outcome).`)
          if (value.jobId !== null && value.jobId !== undefined) lines.push(`A background job (${value.jobId}) is polling; you will be told when it settles.`)
        }
        if (value.scope !== undefined) lines.push('', `Access: ${scopePhrase(value.scope)}`)
        if (typeof value.lifetime === 'string') lines.push(`Lasts: ${value.lifetime} (until ${stamp(value.expiresAt)})`)
        if (typeof value.nextStep === 'string') lines.push('', value.nextStep)
        return text(lines.join('\n'))
      },
    },
    execute: (args, exec) => broker.request(args, exec),
  })

  ctx.tools.register({
    name: 'credential_status',
    description:
      'Report which scoped credentials THIS agent currently holds, what is still pending, and (optionally) whether the ' +
      'shared browser profile is logged in. Never returns a credential value. It lists only this agent\'s own grants: a ' +
      'subagent, a fork, or an earlier session has its own and inherits none of these, so an empty result here is the ' +
      'normal state and is not an error. Call it before assuming a credential exists, and to collect the outcome of a ' +
      'pending device-flow request instead of polling in a loop. Use checkBrowser to branch early — before burning a turn ' +
      'on a provider that will just redirect you to a login page.',
    parameters: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: PROVIDER_IDS,
          description: 'Report only this provider. Omit to report every provider.',
        },
        checkBrowser: {
          type: 'boolean',
          description:
            'Also probe whether the DSH browser window is logged in for each provider\'s origin. A heuristic read of ' +
            'the resulting URL, not a cryptographic fact, and it reads no credential.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          grants: { type: 'array', items: { type: 'object', additionalProperties: true } },
          pending: { type: 'array', items: { type: 'object', additionalProperties: true } },
          providersWithoutGrant: { type: 'array', items: { type: 'string' } },
          browser: { type: 'array', items: { type: 'object', additionalProperties: true } },
          note: { type: 'string' },
        },
        required: ['grants', 'pending', 'providersWithoutGrant'],
        additionalProperties: true,
      },
      render(_args, value) {
        const lines = []
        if (value.grants.length === 0) {
          lines.push('No live credential grants for this agent.')
        } else {
          lines.push('Live grants:')
          for (const grant of value.grants) {
            lines.push(`  ${grant.provider} — ${scopePhrase(grant.scope)} — ${grant.state}, expires ${stamp(grant.expiresAt)}`)
            lines.push(`    mounted for credential_exec as $${grant.mountEnvVar ?? '(none declared)'}; requested because: ${grant.purpose}`)
          }
        }
        if (value.pending.length > 0) {
          lines.push('', 'Pending:')
          for (const flow of value.pending) {
            if (flow.state === 'waiting') {
              lines.push(`  ${flow.provider} — waiting. Open ${flow.verificationUri} and enter ${flow.userCode} (expires ${stamp(flow.expiresAt)}).`)
            } else {
              lines.push(`  ${flow.provider} — ${flow.state}: ${flow.detail}`)
            }
          }
        }
        if (value.providersWithoutGrant.length > 0) {
          lines.push('', `No grant held for: ${value.providersWithoutGrant.join(', ')}.`)
        }
        if (Array.isArray(value.browser) && value.browser.length > 0) {
          lines.push('', 'Browser profile:')
          for (const probe of value.browser) lines.push(`  ${probe.provider} — ${probe.state}: ${probe.detail}`)
        }
        lines.push('', value.note)
        return text(lines.join('\n'))
      },
    },
    execute: (args, exec) => broker.status(args, exec),
  })

  ctx.tools.register({
    name: 'credential_revoke',
    description:
      'Give back a credential this agent was granted, and withdraw any pending request for it. Use it as soon as the ' +
      'task that needed the credential is finished, and whenever the user asks you to stop using it. This forgets the ' +
      'credential in the harness store immediately; the provider is NOT told, so the credential may remain valid there ' +
      'until it expires or the user revokes it on the provider\'s site — say so if the user needs it truly dead. ' +
      'Revoking is always allowed and needs no approval.',
    parameters: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: PROVIDER_IDS,
          description: 'Which provider\'s grant to drop.',
        },
        all: {
          type: 'boolean',
          description:
            'Also clear the durable token cache for this provider. Do this only when the user wants the credential ' +
            'gone for good: without it, a future session can still reuse the approved token (after asking the user again).',
        },
      },
      required: ['provider'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          revoked: { type: 'boolean' },
          provider: { type: 'string' },
          cancelledFlows: { type: 'array', items: { type: 'string' } },
          durableCacheCleared: { type: 'boolean' },
          issuerNotified: { type: 'boolean' },
          detail: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['revoked', 'provider', 'detail'],
        additionalProperties: true,
      },
      render(_args, value) {
        const lines = [
          `${value.revoked ? 'Revoked' : 'Nothing to revoke'} — ${value.provider}`,
          value.detail,
        ]
        if (value.cancelledFlows.length > 0) lines.push(`Withdrew pending request(s): ${value.cancelledFlows.join(', ')}`)
        if (value.durableCacheCleared === true) lines.push('The durable token cache was cleared; a later session will need the full browser step again.')
        if (typeof value.note === 'string') lines.push(value.note)
        return text(lines.join('\n'))
      },
    },
    execute: (args, exec) => broker.revoke(args, exec),
  })

  // `credential_exec` is advertised only when there is a shell executor to run with.
  //
  // This is the advertisement gate the sandbox family uses, read for what it
  // actually is: there, `sandbox_permissions`/`justification` appear only when the
  // CAPABILITY that would act on them is mounted — an apply-time fact. The
  // credential analogue is the shell executor: without it `credential_exec` could
  // only ever refuse, and a tool that cannot succeed is noise in the catalog.
  //
  // What this deliberately is NOT is a gate on RUNTIME grant state (advertise once
  // a grant exists, withdraw it on expiry). `dsh-tools` records that
  // "registration, disposal, or scoped restriction may invalidate reuse from the
  // first changed schema token", so a catalog that grew and shrank a tool would
  // churn the request prefix exactly where the harness works hardest to keep it
  // stable. The gate that protects the credential — may THIS agent spend THIS
  // grant — belongs at execution time, and it is there.
  if (shell === undefined) {
    logger.warn(
      '[credential-broker] no shell executor is mounted, so credential_exec is not advertised; ' +
        'credential_request/status/revoke remain available',
    )
  } else ctx.tools.register({
    name: 'credential_exec',
    description:
      'Run ONE shell command with a granted credential injected into that command\'s environment, and with any ' +
      'occurrence of the value destroyed in the output before you see it. This is the only way to spend a brokered ' +
      'credential: the value is never added to your ambient environment, so ordinary shell calls do not carry it. ' +
      'Requires a live grant from credential_request — a credential is never inherited from a parent agent, a fork, or ' +
      'an earlier session, so call credential_status if you are unsure. ' +
      'Do not try to read or print the credential: the value is redacted from this result, and a command that tries to ' +
      'exfiltrate it in pieces will simply produce useless output.',
    parameters: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: PROVIDER_IDS,
          description: 'Which grant to spend. Its declared environment variable is injected for this command only.',
        },
        command: {
          type: 'string',
          description:
            'The command to run. It sees the credential as the provider\'s conventional environment variable, so ' +
            'ordinary tools work unchanged (for GitHub: gh, git, and any code reading GH_TOKEN).',
        },
        workdir: { type: 'string', description: 'Working directory for the command. Defaults to the executor\'s own.' },
        timeoutMs: { type: 'number', description: 'Timeout for this command in milliseconds.' },
      },
      required: ['provider', 'command'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          provider: { type: 'string' },
          exitCode: {},
          timedOut: { type: 'boolean' },
          aborted: { type: 'boolean' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          redactedOccurrences: { type: 'number' },
          stdoutTruncated: { type: 'boolean' },
          stderrTruncated: { type: 'boolean' },
          mountedAs: { type: 'string' },
          detail: { type: 'string' },
        },
        required: ['provider', 'exitCode', 'stdout', 'stderr', 'detail'],
        additionalProperties: true,
      },
      render(_args, value) {
        const lines = [
          `credential_exec — ${value.provider} — exit ${value.exitCode}`,
          value.detail,
        ]
        if (value.redactedOccurrences > 0) {
          lines.push(`(${value.redactedOccurrences} occurrence(s) of the credential were removed from this output.)`)
        }
        if (value.timedOut === true) lines.push('(the command was cut short by its timeout)')
        if (value.stdout.length > 0) lines.push('', 'stdout:', value.stdout)
        if (value.stderr.length > 0) lines.push('', 'stderr:', value.stderr)
        return text(lines.join('\n'))
      },
    },
    execute: (args, exec) => broker.exec(args, exec),
  })

  // ── additive: a settings-surface flow per device provider ─────────────────
  // Present only when `ctx.authorization` is mounted. It writes the durable token
  // CACHE, never an agent-bound grant, because a human asked — and a later agent
  // request then reuses that token after its own approval. Registration is
  // optional by design: the broker's own device flow needs no such service, so an
  // unmounted `authorization` degrades to "no settings button", not to "no
  // brokering".
  //
  // Registered through `ctx.inject`, NOT through an apply-time `ctx.get`.
  //
  // An apply-time read is a race on activation order: if the authorization row
  // activates after this one, the check sees `undefined` and the flows are never
  // registered — silently, because "no flows" and "no service" look identical from
  // here. Verified in-host with the service mounted: the apply-time form
  // registered 0 of 37 live flows, and this form registers 1. `ctx.inject` states
  // the dependency and runs the registration when the service appears, which is
  // how `dsh-llm-pi-ai` registers its own login flows. When the seam is never
  // mounted the callback simply never runs, which is the intended degradation.
  ctx.inject(['authorization'], (authorized) => {
    for (const provider of PROVIDERS) {
      if (provider.source !== 'device') continue
      try {
        authorized.authorization.registerFlow({
          key: `${name}/${provider.id}`,
          label: `${provider.label} (${provider.id})`,
          methods: [{ id: 'device', label: 'Authorize with a one-time code' }],
          async run(session) {
            const nativeScopes = (provider.defaultPermissions ?? [])
              .map((permission) => provider.permissions[permission]?.native ?? [])
              .flat()
            await broker.cacheFromFlow({
              provider,
              nativeScopes,
              signal: session.signal,
              notify: (notice) => session.notify(notice),
            })
          },
        })
      } catch (error) {
        logger.warn('[credential-broker] could not register the %s authorization flow: %s', provider.id, error?.message ?? String(error))
      }
    }
  })

  // Fiber-scoped teardown: a pending device flow must not outlive the plugin.
  if (typeof ctx.effect === 'function') {
    ctx.effect(
      function* () {
        yield () => broker.dispose()
      },
      'credential-broker.teardown',
    )
  }
}
