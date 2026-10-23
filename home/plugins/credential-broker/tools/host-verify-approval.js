// In-host verification of the APPROVAL and AUDIT paths — the two things nothing
// else can prove.
//
// Everything else about this plugin can be verified with fakes. These cannot:
//
//   1. The real `ctx.approval.request` must ACCEPT the request shape this plugin
//      builds (a live agent, the tool name, the call id, and the generated scope
//      block as `reason`) and resolve `allowed-once`. Every prior verification
//      stubbed the approval, so the affirmative path through the real service had
//      never run.
//   2. The audit record must really exist. The claim is that `approval/asked` and
//      `approval/decided` land in the session log carrying the legible scope block
//      — who asked, for which provider, for how much access, for how long, and
//      why — while the credential VALUE appears nowhere in that log. That is the
//      whole answer to "what is the audit record", so it needs evidence rather
//      than an argument.
//
// The answerer below is the pattern the ACP automation bridge uses: a terminal
// `approval/request` listener supplying a machine decision. It is deliberately
// NARROW — it answers only `credential_request` and delegates everything else — so
// a verification run cannot silently auto-approve unrelated work. It exists only
// under an explicit --patch overlay and must never be mounted in a real session;
// a machine answering its own credential request is exactly what the approval seam
// exists to prevent.
//
//   node lib/bin.js --profile headless \
//     --patch tools/host-verify-approval.patch.yml \
//     "Call credential_broker_selfverify_approval once, then reply with OK"
//
// Then read the session log the run wrote:
//   grep -c 'approval/asked' <session>.jsonl
//   grep -c 'approval/decided' <session>.jsonl

import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createBroker } from '../broker.js'
import { FIXTURE_PROVIDER, TOKEN } from './host-verify.js'

export const name = 'credential-broker-approval-verify'
export const inject = ['credentials', 'tools', 'approval']

const REPORT_PATH = join(tmpdir(), 'credential-broker-approval-verify.txt')

export function apply(ctx) {
  const lines = []
  const record = (line) => {
    lines.push(line)
    try {
      writeFileSync(REPORT_PATH, `${lines.join('\n')}\n`, 'utf8')
    } catch {
      // A failed report write must not mask the verification.
    }
  }

  record(`apply ran at ${new Date().toISOString()}`)

  // The machine answerer: narrow, and loudly documented as verification-only.
  let answered = 0
  ctx.on('approval/request', (request, next) => {
    if (request?.toolName !== 'credential_request') return next()
    answered += 1
    record(`answerer saw a real approval request for tool "${String(request.toolName)}" with a ${String(request.reason ?? '').length}-character reason`)
    return 'allowed-once'
  })

  ctx.tools.register({
    name: 'credential_broker_selfverify_approval',
    description: 'Run the broker through the REAL approval service and report what happened, so the audit record can be inspected.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: value }]
      },
    },
    async execute(_args, exec) {
      const answersBefore = answered
      let poll = 0
      const fetchImpl = async (url) => {
        const json = (body) => ({ json: async () => body })
        if (String(url).includes('/device')) {
          return json({ device_code: 'approval-verify-code', user_code: 'QK7P-2M4D', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 })
        }
        poll += 1
        return json(poll === 1 ? { error: 'authorization_pending' } : { access_token: TOKEN, token_type: 'bearer', scope: 'public_repo workflow' })
      }

      const broker = createBroker({
        credentials: ctx.credentials,
        jobs: ctx.get('jobs'),
        shell: ctx.get('shell'),
        logger: ctx.logger,
        providers: [FIXTURE_PROVIDER],
        config: { defaultPollIntervalMs: 1, slowDownIncrementMs: 1 },
        sleep: async () => {},
        fetchImpl,
        // The REAL approval service, and the REAL policy derivation this plugin
        // uses in production — nothing about the approval path is stubbed here.
        approvalRequest: (request) => ctx.approval.request(request),
        approvalPolicy: (session) => ctx.approval.overrideOf(session) ?? ctx.approval.config?.policy ?? 'ask',
      })

      const toolExec = { callId: exec.callId, name: 'credential_request', agent: exec.agent, signal: exec.signal }
      try {
        const policy = ctx.approval.overrideOf(exec.agent.session) ?? ctx.approval.config?.policy ?? 'unknown'
        record(`this session's effective approval policy: ${String(policy)}`)
        const requested = await broker.request(
          { provider: 'github', purpose: 'verify that the real approval service and its audit record behave as designed' },
          toolExec,
        )
        record(`real approval path: request -> ${requested.status} (answerer invocations: ${answered - answersBefore})`)
        record(`granted scope: ${JSON.stringify(requested.scope ?? null)}; lifetime: ${String(requested.lifetime ?? 'n/a')}`)
        // The claim under test: the value is absent from what the MODEL sees.
        record(`the value appears in the model-facing result: ${JSON.stringify(requested).includes(TOKEN)} (must be false)`)

        const jobs = ctx.get('jobs')
        if (requested.jobId !== null && requested.jobId !== undefined && jobs !== undefined) {
          const settled = await jobs.wait(requested.jobId, 20000, exec.agent)
          record(`agent-owned job: ${String(settled.status)}`)
        }

        const status = await broker.status({ provider: 'github' }, toolExec)
        record(`grants after the real approval: ${status.grants.length}; state=${status.grants[0]?.state ?? 'n/a'}`)

        const revoked = await broker.revoke({ provider: 'github', all: true }, toolExec)
        record(`cleanup: revoked=${String(revoked.revoked)}`)
      } catch (error) {
        record(`FAILED: ${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`)
      } finally {
        try {
          await broker.revoke({ provider: 'github', all: true }, toolExec)
        } catch {
          // Best effort.
        }
        broker.dispose()
        record('done')
      }
      return lines.join('\n')
    },
  })
}
