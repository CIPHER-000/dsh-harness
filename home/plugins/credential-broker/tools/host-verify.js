// In-host verification of the credential broker against the REAL services.
//
// Why this exists: the unit and integration suites prove the broker's logic, but
// they run against a fake credential store, a fake shell and a fake job registry.
// Four things can only be proven inside a real DSH host process, and all four are
// load-bearing:
//
//   1. A grant WRITE lands in the real credential store. The store admits a
//      payload only if every nested value survives a JSON round trip and is a
//      plain object or array — the rule this plugin's own `assertJsonSafe` mirrors.
//   2. A brokered COMMAND receives the credential. `dsh-subprocess` scrubs parent
//      environment names matching *KEY*/*TOKEN*/*SECRET*/*PASSWORD* and then merges
//      an explicit `env` AFTER the scrub; the whole mount design rests on that
//      ordering, and nothing outside a real spawn can confirm it.
//   3. The polling loop runs as a real agent-OWNED background job. The registry
//      accepts an owner only when the instance is the one currently registered
//      under its id, so a synthetic agent cannot stand in for this.
//   4. `apply` itself runs. Cordis's inject guard rejects an undeclared service
//      read at apply time and takes the whole plugin tree down, which is a boot
//      failure no unit test can see unless its fake reproduces the guard.
//
// It is mounted from a `--patch` overlay (never from the home layer) and its work
// is driven by a TOOL CALL, so a real registered agent is available:
//
//   node lib/bin.js --profile headless \
//     --patch tools/host-verify.patch.yml \
//     "Call credential_broker_selfverify once, then reply with OK"
//
// The human's approval and the provider's HTTP are the only simulated steps —
// exactly the two a host cannot supply by itself. Every record it writes is
// revoked before it returns, and the report is written to a file because the DSH
// logger's output does not reach a headless run's stdout:
//
//   %TEMP%/credential-broker-host-verify.txt

import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createBroker } from '../broker.js'

export const name = 'credential-broker-host-verify'
// `tools` is declared for the same reason the broker declares it: registering a
// tool reads `ctx.tools`, and the guard throws on an undeclared read.
export const inject = ['credentials', 'tools']

export const TOKEN = 'gho_HOST_VERIFY_SECRET_0123456789'
const REPORT_PATH = join(tmpdir(), 'credential-broker-host-verify.txt')

/** One fixture provider whose HTTP is stubbed, so no network is touched. */
export const FIXTURE_PROVIDER = {
  id: 'github',
  label: 'GitHub (host verification fixture)',
  origin: 'https://github.com',
  source: 'device',
  summary: 'Host verification fixture.',
  permissions: {
    public_repo: { description: 'Read and write public repositories.', native: ['public_repo'] },
    workflow: { description: 'Add or update workflow files.', native: ['workflow'] },
    repo: { description: 'Everything, private included.', native: ['repo'], dangerous: true },
  },
  defaultPermissions: ['public_repo', 'workflow'],
  resourceScoped: false,
  device: {
    clientId: 'fixture-client-id',
    scopeSeparator: ' ',
    endpoints: {
      deviceAuthorization: 'https://fixture.invalid/device',
      token: 'https://fixture.invalid/token',
      revoke: null,
    },
    headers: { Accept: 'application/json' },
    grantType: 'urn:ietf:params:oauth:grant-type:device_code',
    verificationUri: 'https://github.com/login/device',
  },
  mount: { envVar: 'GH_TOKEN', header: 'Authorization', prefix: 'Bearer ' },
}

export function apply(ctx) {
  const lines = []
  const record = (line) => {
    lines.push(line)
    try {
      writeFileSync(REPORT_PATH, `${lines.join('\n')}\n`, 'utf8')
    } catch {
      // A failed report write must not mask the verification itself.
    }
    try {
      ctx.logger.info('[verification] %s', line)
    } catch {
      // The logger is not load-bearing here.
    }
  }

  // Written before anything can fail, so a later crash still proves that the
  // plugin loaded and applied.
  record(`apply ran at ${new Date().toISOString()} (profile headless)`)
  record(`report: ${REPORT_PATH}`)

  ctx.tools.register({
    name: 'credential_broker_selfverify',
    description: 'Run the credential broker\'s in-host verification against the real services, then report the steps it took.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: value }]
      },
    },
    async execute(_args, exec) {
      const shell = ctx.get('shell')
      const jobs = ctx.get('jobs')
      const agent = exec.agent
      record(`services - credentials: yes, shell: ${shell === undefined ? 'ABSENT' : 'yes'}, jobs: ${jobs === undefined ? 'ABSENT' : 'yes'}`)
      record(`real agent id: ${String(agent.id)}; session: ${String(agent.session.header.id)}`)

      let poll = 0
      const fetchImpl = async (url) => {
        const json = (body) => ({ json: async () => body })
        if (String(url).includes('/device')) {
          return json({ device_code: 'host-verify-device-code', user_code: 'HOST-VERIFY', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 })
        }
        poll += 1
        return json(poll === 1 ? { error: 'authorization_pending' } : { access_token: TOKEN, token_type: 'bearer', scope: 'public_repo workflow' })
      }

      const broker = createBroker({
        credentials: ctx.credentials,
        jobs,
        shell,
        logger: ctx.logger,
        providers: [FIXTURE_PROVIDER],
        config: { defaultPollIntervalMs: 1, slowDownIncrementMs: 1, execTimeoutMs: 60000 },
        sleep: async () => {},
        fetchImpl,
        // The human's consent, simulated: this probe exists to prove the write,
        // mount and job paths, not to re-prove the approval path.
        approvalPolicy: () => 'ask',
        approvalRequest: async () => 'allowed-once',
      })

      const toolExec = { callId: exec.callId, name: 'credential_request', agent, signal: exec.signal }
      const scope = 'credential-broker/'

      try {
        const requested = await broker.request({ provider: 'github', purpose: 'in-host verification of the write and mount paths' }, toolExec)
        record(`request: ${requested.status}; jobId: ${String(requested.jobId)}`)
        record(`the code a human would be told to enter: ${String(requested.userCode)} at ${String(requested.verificationUri)}`)

        if (requested.jobId !== null && requested.jobId !== undefined && jobs !== undefined) {
          // A REAL agent-owned job: this is the path that could not be exercised
          // with a synthetic owner.
          const settled = await jobs.wait(requested.jobId, 20000, agent)
          record(`agent-owned polling job settled: ${String(settled.status)} (${String(settled.detail ?? 'no detail')})`)
          const owned = jobs.list(agent)
          record(`jobs visible to this agent: ${owned.map((job) => `${String(job.id)}:${job.status}`).join(', ') || '(none)'}`)
        } else {
          record('agent-owned job: NOT STARTED (jobId absent)')
        }

        const status = await broker.status({ provider: 'github' }, toolExec)
        record(`status after grant: grants=${status.grants.length} state=${status.grants[0]?.state ?? 'n/a'} mount=${status.grants[0]?.mountEnvVar ?? 'n/a'}`)
        const listed = []
        for (const entry of await ctx.credentials.listRecords()) {
          if (String(entry.key).startsWith(scope)) listed.push(String(entry.key))
        }
        record(`real store lists under our scope: ${listed.length === 0 ? '(nothing)' : listed.join(', ')}`)

        if (shell === undefined) {
          record('exec: SKIPPED (no shell executor in this composition)')
        } else {
          const executed = await broker.exec({ provider: 'github', command: 'Write-Output "value is $env:GH_TOKEN"' }, toolExec)
          record(`exec: exit=${String(executed.exitCode)} mountedAs=${String(executed.mountedAs)} redacted=${String(executed.redactedOccurrences)}`)
          record(`exec raw stdout: ${JSON.stringify(executed.stdout.slice(0, 160))}`)
          record(`exec leaked the real value? ${executed.stdout.includes(TOKEN)} (must be false)`)
        }

        // The nested dispatch the browser probe depends on.
        //
        // `credential_status({checkBrowser: true})` probes a provider's origin by
        // calling `ctx.tools.execute` for an MCP browser tool BY NAME with a
        // synthesized call id. If that nested dispatch is not actually supported,
        // the probe can only ever answer `unknown` — a feature that is silently
        // dead rather than visibly broken. So verify the MECHANISM here, and verify
        // the name it dispatches to resolves, without launching Chrome (a stray
        // browser window is not something a test run should open).
        if (typeof ctx.tools.execute !== 'function') {
          record('ctx.tools.execute is unavailable; the browser probe would degrade to unknown')
        } else {
          const browserTool = ctx.tools.get('mcp__browser__browser_navigate')
          record(`the browser tool the probe dispatches to resolves: ${browserTool === undefined ? 'NO' : 'yes'}`)
          try {
            const nested = await ctx.tools.execute({
              callId: 'credential-broker-probe-selfcheck',
              name: 'credential_status',
              arguments: {},
              agent,
              signal: exec.signal,
            })
            const isError = nested !== null && typeof nested === 'object' && nested.isError === true
            record(`nested ctx.tools.execute -> returned ${isError ? 'an error result' : 'a result'} (mechanism works: ${String(!isError)})`)
            if (isError) {
              // The failure detail matters: a nested dispatch that always fails makes
              // the browser probe silently useless, so read WHY rather than noting it.
              const code = nested.error === undefined || nested.error === null ? '(none)' : `${String(nested.error.name ?? '?')}/${String(nested.error.code ?? '?')}`
              record(`  failure code: ${code}`)
              const blocks = Array.isArray(nested.content) ? nested.content : []
              const text = blocks
                .filter((block) => block !== null && typeof block === 'object' && typeof block.text === 'string')
                .map((block) => block.text)
                .join(' | ')
              record(`  failure text: ${JSON.stringify(text.slice(0, 300))}`)
            }
          } catch (error) {
            record(`nested ctx.tools.execute THREW: ${String(error?.message ?? error)}`)
          }
        }

        const revoked = await broker.revoke({ provider: 'github', all: true }, toolExec)
        const remaining = []
        for (const entry of await ctx.credentials.listRecords()) {
          if (String(entry.key).startsWith(scope)) remaining.push(String(entry.key))
        }
        record(`revoke: revoked=${String(revoked.revoked)} remainingUnderScope=${remaining.length}`)
      } catch (error) {
        record(`FAILED: ${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`)
      } finally {
        try {
          await broker.revoke({ provider: 'github', all: true }, toolExec)
        } catch {
          // Best effort; the listing above already reported what remains.
        }
        broker.dispose()
        record('done')
      }

      return lines.join('\n')
    },
  })
}
