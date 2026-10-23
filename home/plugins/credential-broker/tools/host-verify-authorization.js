// In-host verification of the AUTHORIZATION-SURFACE integration.
//
// This deployment does not mount `@deepseek-ai/dsh-authorization` (verified live),
// which means the one branch of the broker that talks to it has never executed:
// `index.js` registers a flow per device provider inside `if (authorization !==
// undefined)`, and `broker.cacheFromFlow` — the function that flow's `run` calls —
// has no other caller. Untested code that only runs in a *different* deployment is
// exactly the code that breaks there.
//
// So this overlay mounts the real `@deepseek-ai/dsh-authorization` row alongside
// the verification plugin and exercises the integration against the real seam:
//
//   1. the broker's flow registers at all (a key-format or DUPLICATE_FLOW mistake
//      would surface here and nowhere else);
//   2. the flow's `notify` really carries the device code and the verification URL
//      through the seam's own notice vocabulary — the same values this plugin
//      would otherwise relay in chat;
//   3. `cancel(key)` settles the attempt as `cancelled` AND leaves no record
//      behind, which is the half of "the flow owns the write" that a cancel can
//      violate;
//   4. `cacheFromFlow`'s success path commits the durable token cache, verified
//      separately against a local RFC 8628 server so no real provider is bothered.
//
// The successful-through-`begin()` commit is deliberately NOT attempted here: it
// would require a human to enter a real device code, and the seam itself enforces
// that half (it refuses a flow that resolves without committing during the
// attempt), which the cancel case below already shows it does.
//
//   node lib/bin.js --profile headless \
//     --patch tools/host-verify-authorization.patch.yml \
//     "Call credential_broker_selfverify_authorization once, then reply with OK"

import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createBroker } from '../broker.js'

export const name = 'credential-broker-authorization-verify'
export const inject = ['credentials', 'tools']

const REPORT_PATH = join(tmpdir(), 'credential-broker-authorization-verify.txt')
const KEY = 'credential-broker/github'
const FIXTURE_TOKEN = 'gho_AUTHORIZATION_VERIFY_0123456789'

const FIXTURE_PROVIDER = {
  id: 'github',
  label: 'GitHub (authorization verification fixture)',
  origin: 'https://github.com',
  source: 'device',
  summary: 'Authorization verification fixture.',
  permissions: {
    public_repo: { description: 'Read and write public repositories.', native: ['public_repo'] },
    workflow: { description: 'Add or update workflow files.', native: ['workflow'] },
  },
  defaultPermissions: ['public_repo', 'workflow'],
  resourceScoped: false,
  device: {
    clientId: 'fixture-client-id',
    scopeSeparator: ' ',
    endpoints: { deviceAuthorization: 'https://fixture.invalid/device', token: 'https://fixture.invalid/token', revoke: null },
    headers: { Accept: 'application/json' },
    grantType: 'urn:ietf:params:oauth:grant-type:device_code',
    verificationUri: 'https://github.com/login/device',
  },
  mount: { envVar: 'GH_TOKEN' },
}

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

  ctx.tools.register({
    name: 'credential_broker_selfverify_authorization',
    description: 'Exercise the broker\'s ctx.authorization integration against the real service, then report the steps.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: value }]
      },
    },
    async execute() {
      const authorization = ctx.get('authorization')
      const scope = 'credential-broker/'
      const recordsUnderScope = async () => {
        const found = []
        for (const entry of await ctx.credentials.listRecords()) {
          if (String(entry.key).startsWith(scope)) found.push(String(entry.key))
        }
        return found
      }

      try {
        if (authorization === undefined) {
          record('ctx.authorization is ABSENT — the overlay did not mount it, so nothing here can run')
          return lines.join('\n')
        }
        record('ctx.authorization is present')

        // 1. Did the broker's flow register?
        const listed = authorization.list()
        const mine = listed.filter((entry) => String(entry.key) === KEY)
        record(`flows registered by the broker: ${mine.length} (of ${listed.length} total)`)
        for (const entry of mine) {
          record(`  key=${String(entry.key)} label=${String(entry.label)} methods=${entry.methods.map((method) => String(method.id)).join(',')} inFlight=${String(entry.inFlight)}`)
        }
        const described = authorization.describe(KEY)
        record(`describe(${KEY}) reports: ${described === undefined ? 'undefined' : String(described.label)}`)

        // 2/3. Start an attempt, catch the notice, cancel it, and confirm that a
        // cancelled attempt commits nothing.
        // 2/3. Start an attempt, catch the notice, cancel it, and confirm that a
        // cancelled attempt commits nothing.
        if (mine.length === 0) {
          record('SKIPPED the attempt: the broker registered no flow, so there is nothing to begin')
          record('done')
          return lines.join('\n')
        }
        const notices = []
        const before = await recordsUnderScope()
        // The rejection handler is attached IMMEDIATELY. `begin()` can reject fast
        // (NO_FLOW, ALREADY_IN_FLIGHT) while the notice wait below still runs, and
        // an unhandled rejection makes Node terminate the process — which is
        // exactly how this probe failed its first run, taking the report with it.
        let attemptError = null
        const attempt = authorization.begin({
          key: KEY,
          method: 'device',
          interaction: {
            notify(notice) {
              notices.push({ message: String(notice.message ?? ''), url: String(notice.url ?? ''), code: String(notice.code ?? '') })
            },
            prompt() {
              // A device flow polls and never prompts; this must stay unreachable.
              return Promise.reject(new Error('a device flow must not prompt for input'))
            },
          },
        }).catch((error) => {
          attemptError = error
          return null
        })

        const deadline = Date.now() + 25000
        while (notices.length === 0 && attemptError === null && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        record(`notices delivered through the seam: ${notices.length}`)
        for (const notice of notices) {
          record(`  message=${JSON.stringify(notice.message.slice(0, 90))}`)
          record(`  url=${notice.url} code=$(redacted ${notice.code.length} chars)`)
        }

        if (attemptError !== null) {
          record(`begin() REJECTED: ${String(attemptError?.message ?? attemptError)}`)
        } else {
          authorization.cancel(KEY)
          const outcome = await attempt
          record(`attempt after cancel -> ${JSON.stringify(outcome)}`)
        }
        const after = await recordsUnderScope()
        record(`records under our scope before=${before.length} after=${after.length} (a cancelled attempt must commit nothing)`)

        // 4. The success path of the same function the flow calls, against a local
        // RFC 8628 server, so the cache commit is proven without a real provider.
        const server = createServer((request, response) => {
          let body = ''
          request.on('data', (chunk) => {
            body += chunk
          })
          request.on('end', () => {
            const reply = (payload) => {
              response.writeHead(200, { 'content-type': 'application/json' })
              response.end(JSON.stringify(payload))
            }
            if (request.url === '/device') {
              reply({ device_code: 'authz-verify-code', user_code: 'AUTH-VRFY', verification_uri: 'http://127.0.0.1/verify', expires_in: 900, interval: 1 })
              return
            }
            reply({ access_token: FIXTURE_TOKEN, token_type: 'bearer', scope: 'public_repo workflow' })
          })
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        const port = server.address().port
        try {
          const provider = {
            ...FIXTURE_PROVIDER,
            device: {
              ...FIXTURE_PROVIDER.device,
              endpoints: { deviceAuthorization: `http://127.0.0.1:${port}/device`, token: `http://127.0.0.1:${port}/token`, revoke: null },
            },
          }
          const broker = createBroker({
            credentials: ctx.credentials,
            logger: ctx.logger,
            providers: [provider],
            fetchImpl: (url, init) => fetch(url, init),
            sleep: async () => {},
          })
          const cacheNotices = []
          await broker.cacheFromFlow({
            provider,
            nativeScopes: ['public_repo', 'workflow'],
            signal: new AbortController().signal,
            notify: (notice) => cacheNotices.push(notice),
          })
          record(`cacheFromFlow: notices=${cacheNotices.length} url=${String(cacheNotices[0]?.url ?? 'n/a')} code=${String(cacheNotices[0]?.code ?? 'n/a')}`)
          const written = await recordsUnderScope()
          record(`cacheFromFlow committed: ${written.join(', ') || '(nothing)'}`)
          for (const entry of await ctx.credentials.listRecords()) {
            if (String(entry.key).startsWith(scope)) await ctx.credentials.deleteRecord(String(entry.key))
          }
          const cleaned = await recordsUnderScope()
          record(`after cleanup: ${cleaned.length} record(s) under our scope`)
        } finally {
          await new Promise((resolve) => server.close(resolve))
        }
      } catch (error) {
        record(`FAILED: ${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`)
      } finally {
        for (const entry of await ctx.credentials.listRecords()) {
          if (String(entry.key).startsWith(scope)) {
            try {
              await ctx.credentials.deleteRecord(String(entry.key))
            } catch {
              // Best effort.
            }
          }
        }
        record('done')
      }
      return lines.join('\n')
    },
  })
}
