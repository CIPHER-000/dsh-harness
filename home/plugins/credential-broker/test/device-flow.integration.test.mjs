// Integration tests for the device flow over REAL HTTP sockets.
//
// The unit suite stubs `fetch`, which is the right way to drive the protocol's
// failure modes deterministically — but a stub also hides everything that only
// exists at the socket boundary: how the request body is actually encoded, that
// the provider's real field names are the ones being read, and that the polling
// loop's real timers and abort plumbing work rather than only its arithmetic.
//
// So this file stands up a local HTTP server that speaks RFC 8628 and points a
// provider definition at it, then runs the whole path through: request -> device
// code -> poll (pending, slow_down, success) -> grant committed -> exec mounts the
// value and scrubs it out of the output.
//
// The clock is the only thing still compressed: `sleep` records the interval it
// was asked for and then waits 50 ms, so the assertions on the backoff arithmetic
// stay deterministic and the suite stays fast — while real `setTimeout` and real
// `AbortSignal` handling are still exercised.

import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { createBroker } from '../broker.js'
import { createFakeHarness } from './harness.mjs'

const TOKEN = 'gho_INTEGRATION_SECRET_0123456789'
const DEVICE_CODE = 'device-code-from-the-fake-provider'
const USER_CODE = '98AF-E16D'

/** A local provider that speaks the two device-flow endpoints. */
function startFakeProvider(script) {
  const seen = { deviceRequests: [], tokenRequests: [] }
  let tokenCall = 0
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      const params = new URLSearchParams(body)
      const reply = (payload) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }
      if (request.url === '/device') {
        seen.deviceRequests.push({
          clientId: params.get('client_id'),
          scope: params.get('scope'),
          contentType: request.headers['content-type'],
        })
        reply(script.device)
        return
      }
      if (request.url === '/token') {
        tokenCall += 1
        seen.tokenRequests.push({
          clientId: params.get('client_id'),
          deviceCode: params.get('device_code'),
          grantType: params.get('grant_type'),
        })
        reply(script.token(tokenCall))
        return
      }
      response.writeHead(404)
      response.end()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }))
  })
}

/** A provider pointing at the local server, with the real client-id field intact. */
function localProvider(port) {
  return {
    id: 'github',
    label: 'GitHub (local fake)',
    origin: 'http://127.0.0.1',
    source: 'device',
    summary: 'Integration fixture.',
    permissions: {
      public_repo: { description: 'Read and write public repositories.', native: ['public_repo'] },
      workflow: { description: 'Add or update workflow files.', native: ['workflow'] },
      read: { description: 'Read everything.', native: ['repo'], dangerous: true },
    },
    defaultPermissions: ['public_repo', 'workflow'],
    resourceScoped: false,
    device: {
      clientId: 'test-client-id',
      scopeSeparator: ' ',
      endpoints: {
        deviceAuthorization: `http://127.0.0.1:${port}/device`,
        token: `http://127.0.0.1:${port}/token`,
        revoke: null,
      },
      headers: { Accept: 'application/json' },
      grantType: 'urn:ietf:params:oauth:grant-type:device_code',
      verificationUri: 'http://127.0.0.1/verify',
    },
    mount: { envVar: 'GH_TOKEN', header: 'Authorization', prefix: 'Bearer ' },
  }
}

describe('device flow over real HTTP', () => {
  test('pending, slow_down, then success commits a mounted grant and scrubs the output', async () => {
    const { server, seen, port } = await startFakeProvider({
      device: {
        device_code: DEVICE_CODE,
        user_code: USER_CODE,
        verification_uri: 'http://127.0.0.1/verify',
        expires_in: 900,
        interval: 1,
      },
      token: (call) => {
        if (call === 1) return { error: 'authorization_pending' }
        if (call === 2) return { error: 'slow_down' }
        return { access_token: TOKEN, token_type: 'bearer', scope: 'public_repo workflow' }
      },
    })

    try {
      const intervals = []
      const harness = createFakeHarness()
      // A recording sleep that really waits a little: real timers and real abort
      // handling, deterministic arithmetic.
      harness.ports.sleep = (ms) => {
        intervals.push(ms)
        return new Promise((resolve) => setTimeout(resolve, 50))
      }
      // Real fetch, not a stub.
      harness.ports.fetchImpl = (url, init) => fetch(url, init)
      harness.ports.providers = [localProvider(port)]
      harness.ports.config = { ...harness.ports.config, slowDownIncrementMs: 500 }
      const broker = createBroker(harness.ports)
      const agent = harness.agentFor('agent-integration', 'session-integration')

      const started = await broker.request(
        { provider: 'github', purpose: 'push a workflow file', permissions: ['public_repo', 'workflow'] },
        harness.execFor(agent),
      )
      assert.equal(started.status, 'pending')
      assert.equal(started.userCode, USER_CODE, 'the user code came from the provider response')
      assert.equal(started.verificationUri, 'http://127.0.0.1/verify')

      // The device-code request the provider actually received.
      assert.equal(seen.deviceRequests.length, 1)
      assert.equal(seen.deviceRequests[0].clientId, 'test-client-id')
      assert.equal(seen.deviceRequests[0].scope, 'public_repo workflow', 'native scopes are space-joined')
      assert.match(seen.deviceRequests[0].contentType, /application\/x-www-form-urlencoded/)

      const settlement = await harness.jobs.get(started.jobId).hooks.done
      assert.equal(settlement.status, 'completed', settlement.detail)

      // Three polls, each carrying the protocol's own fields.
      assert.equal(seen.tokenRequests.length, 3)
      for (const request of seen.tokenRequests) {
        assert.equal(request.clientId, 'test-client-id')
        assert.equal(request.deviceCode, DEVICE_CODE)
        assert.equal(request.grantType, 'urn:ietf:params:oauth:grant-type:device_code')
      }
      // slow_down widened the interval by the configured increment. It affects the
      // NEXT sleep, so with a `pending` poll first the widened one is the third.
      assert.equal(intervals.length, 3)
      assert.equal(intervals[1], intervals[0], 'a pending poll does not change the interval')
      assert.equal(intervals[2] - intervals[1], 500, 'slow_down widened the following interval')

      // The grant landed, bound to that agent and session.
      let grant
      for (const [key, record] of harness.records.entries()) {
        if (key.startsWith('credential-broker/github-a')) grant = record.payload.entries['agent-integration']
      }
      assert.ok(grant, 'an agent-bound grant was written')
      assert.equal(grant.token.value, TOKEN)
      assert.deepEqual(grant.scope.permissions, ['public_repo', 'workflow'])
      assert.equal(grant.mount.envVar, 'GH_TOKEN')

      // The pending flow is settled and reports granted.
      const flow = broker.pendingFor('agent-integration').find((candidate) => candidate.flowId === started.flowId)
      assert.equal(flow.state, 'granted')

      // Now spend it: the value rides the child environment and is scrubbed.
      harness.setShellResult({
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: { text: `gh version 2.x\ntoken is ${TOKEN} by the way\n` },
        stderr: { text: '' },
      })
      const executed = await broker.exec({ provider: 'github', command: 'gh auth status' }, harness.execFor(agent))
      assert.equal(harness.shellRuns[0].env.GH_TOKEN, TOKEN)
      assert.equal(executed.stdout.includes(TOKEN), false)
      assert.match(executed.stdout, /\[credential-broker:REDACTED github\]/)
      assert.equal(executed.redactedOccurrences, 1)
      assert.equal(JSON.stringify(executed).includes(TOKEN), false)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('an HTTP failure at the token endpoint fails the flow without committing', async () => {
    // A provider that dies mid-flow: the request that matters is the one that
    // cannot be parsed. The broker must fail closed rather than invent a grant.
    const { server, port } = await startFakeProvider({
      device: { device_code: DEVICE_CODE, user_code: USER_CODE, verification_uri: 'http://127.0.0.1/verify', expires_in: 900, interval: 1 },
      token: () => ({ error: 'incorrect_client_credentials', error_description: 'client id rejected' }),
    })
    try {
      const harness = createFakeHarness()
      harness.ports.sleep = async () => {}
      harness.ports.fetchImpl = async (url, init) => {
        const response = await fetch(url, init)
        // The token endpoint is killed after the device code was issued.
        if (String(url).endsWith('/token')) throw new Error('connection reset')
        return response
      }
      harness.ports.providers = [localProvider(port)]
      const broker = createBroker(harness.ports)
      const agent = harness.agentFor('agent-failure', 'session-failure')
      const started = await broker.request({ provider: 'github', purpose: 'x' }, harness.execFor(agent))
      const settlement = await harness.jobs.get(started.jobId).hooks.done
      assert.equal(settlement.status, 'failed')
      assert.match(settlement.detail, /could not be reached/)
      for (const key of harness.records.keys()) assert.equal(key.startsWith('credential-broker/'), false, `no record for ${key}`)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
