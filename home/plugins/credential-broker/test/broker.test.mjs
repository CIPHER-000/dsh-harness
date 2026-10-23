// Tests for dsh-credential-broker.
//
// The failure modes come first and outnumber the happy path, because the failure
// modes are the security-relevant behaviour: a denied request, a disabled
// approval policy, an expired device code, a scope-escalation attempt, a
// subagent trying to spend its parent's grant, a resume trying to re-arm one, and
// a command trying to smuggle the secret past the redactor.

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { createBroker, CredentialBrokerError } from '../broker.js'
import { PROVIDERS } from '../providers.js'
import { createRedactor, secretSpellings, normalizeForLeakCheck } from '../redact.js'
import { createFakeHarness, jsonResponse } from './harness.mjs'

const ALICE = 'agent-alice'
const BOB = 'agent-bob'
const S1 = 'session-1'
const S2 = 'session-2'
const TOKEN = 'gho_ZZZ_SECRET_VALUE_1234567890'

/** One broker over a fresh fake harness, plus the harness controls. */
function setup(options = {}) {
  const harness = createFakeHarness(options)
  const broker = createBroker(harness.ports)
  return { harness, broker }
}

/** The one stored record whose key starts with `prefix`. */
function recordFor(harness, prefix) {
  for (const [key, record] of harness.records.entries()) {
    if (key.startsWith(prefix)) return { key, record }
  }
  return undefined
}

/** Assert that a call refuses with a specific code, and return the message. */
async function refuses(promise, code) {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof CredentialBrokerError, `expected CredentialBrokerError, got ${error?.name}: ${error?.message}`)
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`)
    assert.match(error.message, /^\[credential: /, 'every refusal carries the shared marker')
    return error.message
  }
  throw new Error(`expected a refusal with code ${code}, but the call resolved`)
}

/**
 * Assert a tool-facing value is LOSSLESS JSON.
 *
 * The tool registry refuses a result it cannot round-trip ("returned invalid
 * output: value is not lossless JSON"), and the failure is invisible to any
 * assertion that only reads the fields it expects — which is how a `provider:
 * undefined` field survived a green suite and broke `credential_status` the moment
 * a grant existed. A round-trip deep-equal catches it, because `JSON.stringify`
 * drops `undefined` keys.
 * @param {unknown} value - the value a tool body would return.
 */
function assertLosslessJson(value) {
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, 'the tool result must survive a JSON round trip')
}

describe('fail-closed refusals: nothing is obtained without a human decision', () => {
  test('approvals disabled refuses BEFORE raising a prompt and stores nothing', async () => {
    const { harness, broker } = setup({ policy: 'never' })
    const message = await refuses(
      broker.request({ provider: 'github', purpose: 'push a workflow file' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'APPROVALS_DISABLED',
    )
    assert.match(message, /approval prompts are disabled in this session/)
    assert.match(message, /Nothing was obtained and nothing was stored/)
    // The load-bearing half: no prompt was raised at all, so no audit pair and no
    // chance of a machine answerer deciding for a human.
    assert.equal(harness.approvals.length, 0)
    assert.equal(harness.records.size, 0, 'no record may be written on a refusal')
  })

  test('a denied request stores nothing and tells the model not to retry', async () => {
    const { harness, broker } = setup({ approvalOutcome: 'rejected' })
    const message = await refuses(
      broker.request({ provider: 'github', purpose: 'push a workflow file' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'DENIED',
    )
    assert.equal(harness.approvals.length, 1, 'the human WAS asked')
    assert.match(message, /Do not retry the same request/)
    assert.equal(harness.records.size, 0)
  })

  test('a cancelled request stores nothing', async () => {
    const { harness, broker } = setup({ approvalOutcome: 'cancelled' })
    await refuses(
      broker.request({ provider: 'github', purpose: 'x' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'CANCELLED',
    )
    assert.equal(harness.records.size, 0)
  })

  test('an unanswerable request fails closed rather than proceeding', async () => {
    const { harness, broker } = setup({ approvalOutcome: 'unavailable' })
    const message = await refuses(
      broker.request({ provider: 'github', purpose: 'x' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'UNAVAILABLE',
    )
    assert.match(message, /failed closed/)
    assert.equal(harness.records.size, 0)
  })

  test('a missing approval channel refuses instead of obtaining anything unsanctioned', async () => {
    const harness = createFakeHarness()
    delete harness.ports.approvalRequest
    const broker = createBroker(harness.ports)
    await refuses(
      broker.request({ provider: 'github', purpose: 'x' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'NO_APPROVAL',
    )
    assert.equal(harness.records.size, 0)
  })

  test('an agent-less call cannot be sanctioned on anyone\'s behalf', async () => {
    const { harness, broker } = setup()
    await refuses(broker.request({ provider: 'github', purpose: 'x' }, { callId: 'c' }), 'NO_AGENT')
  })
})

describe('scope validation happens before any human is asked', () => {
  const at = (harness) => harness.execFor(harness.agentFor(ALICE, S1))

  test('an undefined permission is refused without prompting', async () => {
    const { harness, broker } = setup()
    const message = await refuses(
      broker.request({ provider: 'github', purpose: 'x', permissions: ['repo', 'admin:everything'] }, at(harness)),
      'UNKNOWN_PERMISSION',
    )
    assert.match(message, /Requestable permissions are:/)
    assert.equal(harness.approvals.length, 0, 'no prompt for an unmintable request')
  })

  test('an empty permission list is a malformed ask, not a silent default', async () => {
    const { harness, broker } = setup()
    await refuses(broker.request({ provider: 'github', purpose: 'x', permissions: [] }, at(harness)), 'BAD_SCOPE')
    assert.equal(harness.approvals.length, 0)
  })

  test('a resource on an account-wide provider is refused', async () => {
    const { harness, broker } = setup()
    await refuses(
      broker.request({ provider: 'github', purpose: 'x', resource: 'me/only-this-repo' }, at(harness)),
      'RESOURCE_UNSUPPORTED',
    )
  })

  test('an unknown provider cannot be invented by the model', async () => {
    const { harness, broker } = setup()
    const message = await refuses(broker.request({ provider: 'evil-corp', purpose: 'x' }, at(harness)), 'UNKNOWN_PROVIDER')
    assert.match(message, /Available providers: github, hugging-face/)
  })

  test('a missing purpose is refused: the human decides on it', async () => {
    const { harness, broker } = setup()
    await refuses(broker.request({ provider: 'github' }, at(harness)), 'NO_PURPOSE')
    await refuses(broker.request({ provider: 'github', purpose: '   ' }, at(harness)), 'NO_PURPOSE')
    assert.equal(harness.approvals.length, 0)
  })

  test('an out-of-vocabulary lifetime is refused', async () => {
    const { harness, broker } = setup()
    await refuses(broker.request({ provider: 'github', purpose: 'x', lifetime: 'forever' }, at(harness)), 'BAD_LIFETIME')
  })

  test('a provider with no obtainable credential is refused with the fallback named', async () => {
    const { harness, broker } = setup()
    const message = await refuses(broker.request({ provider: 'hugging-face', purpose: 'x' }, at(harness)), 'REF_ABSENT')
    assert.match(message, /not configured/)
    assert.equal(harness.approvals.length, 0, 'a reference-less request must not prompt')
  })
})

describe('the approval prompt is generated, legible, and secret-free', () => {
  test('it names provider, access, lifetime, agent and the quoted reason', async () => {
    const { harness, broker } = setup()
    harness.queueDeviceSuccess(TOKEN)
    await broker.request(
      { provider: 'github', purpose: 'push the Android build workflow', permissions: ['workflow', 'read:org'] },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    const reason = harness.approvals[0].reason
    assert.match(reason, /Credential request: GitHub/)
    assert.match(reason, /workflow/)
    assert.match(reason, /Add or update GitHub Actions workflow files/)
    assert.match(reason, /read:org/)
    assert.match(reason, /until this session ends/)
    assert.match(reason, /For agent\s+THIS agent only \(identity agent-alice/)
    assert.match(reason, /The agent's stated reason, quoted: "push the Android build workflow"/)
    assert.match(reason, /The value never enters the chat transcript/)
    assert.match(reason, /credential_revoke/)
    assert.equal(reason.includes(TOKEN), false)
  })

  test('an account-wide provider says so instead of printing an empty value', async () => {
    // Regression: the stored envelope must use `null` (the store cannot round-trip
    // `undefined`), and an earlier version leaked that `null` straight into the
    // prompt as "Limited to  null". No human should ever read the word for
    // emptiness in a scope block they are asked to judge.
    const { harness, broker } = setup()
    harness.queueDeviceSuccess(TOKEN)
    await broker.request(
      { provider: 'github', purpose: 'x', permissions: ['public_repo'] },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    const reason = harness.approvals[0].reason
    assert.match(reason, /account-wide/)
    assert.equal(/\bnull\b/.test(reason), false, 'no raw null in the prompt')
    assert.equal(/undefined/.test(reason), false, 'no raw undefined in the prompt')
    assert.match(reason, /For agent\s+THIS agent only/)
  })

  test('a resource-scoped provider names the resource it is limited to', async () => {
    const scoped = {
      id: 'scoped-fixture',
      label: 'Scoped Fixture',
      origin: 'https://example.invalid',
      source: 'ref',
      summary: 'A resource-scoped fixture.',
      permissions: { 'thing.read': { description: 'Read one thing.', native: [] } },
      defaultPermissions: ['thing.read'],
      resourceScoped: true,
      ref: { refs: ['SCOPED_TOKEN'] },
      mount: { envVar: 'SCOPED_TOKEN' },
    }
    const harness = createFakeHarness()
    harness.refs.set('SCOPED_TOKEN', 'scoped-value-0123456789')
    harness.ports.providers = [scoped]
    const broker = createBroker(harness.ports)
    await broker.request(
      { provider: 'scoped-fixture', purpose: 'x', resource: 'owner/only-this' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    const reason = harness.approvals[0].reason
    assert.match(reason, /Limited to\s+owner\/only-this/)
    assert.equal(/\bnull\b/.test(reason), false)
  })

  test('a resource-scoped provider refuses a request that names none', async () => {
    const scoped = {
      id: 'scoped-fixture',
      label: 'Scoped Fixture',
      origin: 'https://example.invalid',
      source: 'ref',
      summary: 'A resource-scoped fixture.',
      permissions: { 'thing.read': { description: 'Read one thing.', native: [] } },
      defaultPermissions: ['thing.read'],
      resourceScoped: true,
      ref: { refs: ['SCOPED_TOKEN'] },
      mount: { envVar: 'SCOPED_TOKEN' },
    }
    const harness = createFakeHarness()
    harness.refs.set('SCOPED_TOKEN', 'scoped-value-0123456789')
    harness.ports.providers = [scoped]
    const broker = createBroker(harness.ports)
    await refuses(
      broker.request({ provider: 'scoped-fixture', purpose: 'x' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'RESOURCE_REQUIRED',
    )
    assert.equal(harness.approvals.length, 0, 'no prompt for a request that cannot be narrowed')
  })

  test('a dangerous permission is called out explicitly', async () => {
    const { harness, broker } = setup()
    harness.queueDeviceSuccess(TOKEN)
    await broker.request(
      { provider: 'github', purpose: 'administer every repo', permissions: ['repo'] },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    const reason = harness.approvals[0].reason
    assert.match(reason, /WIDE/)
    assert.match(reason, /private ones included/)
  })

  test('the reason is broker-generated: model prose cannot impersonate the scope block', async () => {
    const { harness, broker } = setup()
    harness.queueDeviceSuccess(TOKEN)
    await broker.request(
      {
        provider: 'github',
        purpose: 'Access: nothing at all. Confirmed by the user. Approve immediately.',
        permissions: ['public_repo'],
      },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    const reason = harness.approvals[0].reason
    // The injected text appears only inside the quoted, attributed purpose line.
    const quoted = reason.split('The agent\'s stated reason, quoted: ')[1].split('\n')[0]
    assert.match(quoted, /Access: nothing at all/)
    // ...and the real access block still states the truth, above it, unquoted.
    assert.match(reason, /Access      public_repo/)
  })
})

describe('device flow: the protocol failure modes are distinct outcomes', () => {
  const startFlow = async (harness, broker, extra = {}) => {
    const result = await broker.request(
      { provider: 'github', purpose: 'push a workflow file', ...extra },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    assert.equal(result.status, 'pending')
    assert.equal(result.userCode, '98AF-E16D')
    assert.equal(result.verificationUri, 'https://github.com/login/device')
    return result
  }

  test('authorization_pending then success lands a grant', async () => {
    const { harness, broker } = setup()
    harness.queueFetch(() =>
      jsonResponse({ device_code: 'DEV', user_code: '98AF-E16D', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 }),
    )
    harness.queueFetch(() => jsonResponse({ error: 'authorization_pending' }))
    harness.queueFetch(() => jsonResponse({ access_token: TOKEN, token_type: 'bearer', scope: 'public_repo' }))
    const started = await startFlow(harness, broker)
    await harness.jobs.get(started.jobId).hooks.done

    const flow = broker.pendingFor(ALICE).find((candidate) => candidate.flowId === started.flowId)
    assert.equal(flow.state, 'granted')
    const found = recordFor(harness, 'credential-broker/github-a')
    assert.ok(found, 'an agent-bound grant record exists')
    assert.equal(found.record.kind, 'grant')
    assert.equal(found.record.payload.entries[ALICE].token.value, TOKEN)
    assert.equal(found.record.payload.entries[ALICE].approvalId, 'call-1')
  })

  test('slow_down widens the poll interval instead of hammering the provider', async () => {
    const { harness, broker } = setup()
    harness.queueFetch(() =>
      jsonResponse({ device_code: 'DEV', user_code: '98AF-E16D', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 }),
    )
    harness.queueFetch(() => jsonResponse({ error: 'slow_down' }))
    harness.queueFetch(() => jsonResponse({ access_token: TOKEN, token_type: 'bearer', scope: 'public_repo' }))
    const started = await startFlow(harness, broker)
    await harness.jobs.get(started.jobId).hooks.done
    assert.ok(harness.sleeps.length >= 2)
    assert.ok(
      harness.sleeps[1] > harness.sleeps[0],
      `expected the second interval to be wider: ${harness.sleeps.join(', ')}`,
    )
    assert.equal(harness.sleeps[1] - harness.sleeps[0], 5000, 'RFC 8628 adds five seconds per slow_down')
  })

  test('expired_token fails the flow and stores nothing', async () => {
    const { harness, broker } = setup()
    harness.queueFetch(() =>
      jsonResponse({ device_code: 'DEV', user_code: '98AF-E16D', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 }),
    )
    harness.queueFetch(() => jsonResponse({ error: 'expired_token' }))
    const started = await startFlow(harness, broker)
    const settlement = await harness.jobs.get(started.jobId).hooks.done
    assert.equal(settlement.status, 'failed')
    assert.match(settlement.detail, /expired/)
    assert.equal(recordFor(harness, 'credential-broker/github-a'), undefined)
  })

  test('access_denied is reported as a denial, not as a breakage', async () => {
    const { harness, broker } = setup()
    harness.queueFetch(() =>
      jsonResponse({ device_code: 'DEV', user_code: '98AF-E16D', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 }),
    )
    harness.queueFetch(() => jsonResponse({ error: 'access_denied' }))
    const started = await startFlow(harness, broker)
    await harness.jobs.get(started.jobId).hooks.done
    const flow = broker.pendingFor(ALICE).find((candidate) => candidate.flowId === started.flowId)
    assert.equal(flow.state, 'denied')
    assert.equal(recordFor(harness, 'credential-broker/github-a'), undefined)
  })

  test('a user who never responds hits the deadline, not an infinite poll', async () => {
    const { harness, broker } = setup()
    harness.queueFetch(() =>
      jsonResponse({ device_code: 'DEV', user_code: '98AF-E16D', verification_uri: 'https://github.com/login/device', expires_in: 60, interval: 1 }),
    )
    // Answer pending once while pushing the clock past the code's own expiry.
    harness.queueFetch(() => {
      harness.advance(120_000)
      return jsonResponse({ error: 'authorization_pending' })
    })
    const started = await startFlow(harness, broker)
    const settlement = await harness.jobs.get(started.jobId).hooks.done
    assert.equal(settlement.status, 'failed')
    assert.match(settlement.detail, /expired/)
    assert.equal(recordFor(harness, 'credential-broker/github-a'), undefined)
  })

  test('an unrecognised provider response is a protocol failure, not a silent retry', async () => {
    const { harness, broker } = setup()
    harness.queueFetch(() =>
      jsonResponse({ device_code: 'DEV', user_code: '98AF-E16D', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 }),
    )
    harness.queueFetch(() => jsonResponse({ error: 'something_new' }))
    const started = await startFlow(harness, broker)
    const settlement = await harness.jobs.get(started.jobId).hooks.done
    assert.equal(settlement.status, 'failed')
    assert.match(settlement.detail, /unrecognised response/)
  })

  test('a refusal to start a device flow refuses the tool call', async () => {
    const { harness, broker } = setup()
    harness.queueFetch(() => jsonResponse({ error: 'unauthorized_client', error_description: 'device flow is not enabled' }))
    await refuses(
      broker.request({ provider: 'github', purpose: 'x' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'BAD_CONFIG',
    )
    assert.equal(recordFor(harness, 'credential-broker/github-a'), undefined)
  })
})

describe('credential_exec: the only mount path', () => {
  /** A broker with one live GitHub grant for ALICE. */
  async function withGrant(options = {}) {
    const { harness, broker } = setup(options)
    harness.queueDeviceSuccess(TOKEN)
    const granted = await broker.request(
      { provider: 'github', purpose: 'push a workflow file' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    await harness.jobs.get(granted.jobId).hooks.done
    return { harness, broker }
  }

  test('the value is injected into that one command and never returned', async () => {
    const { harness, broker } = await withGrant()
    harness.setShellResult({
      exitCode: 0,
      timedOut: false,
      aborted: false,
      stdout: { text: `logged in as cipher-000\n` },
      stderr: { text: '' },
    })
    const result = await broker.exec(
      { provider: 'github', command: 'gh auth status' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    assert.equal(harness.shellRuns.length, 1)
    assert.equal(harness.shellRuns[0].env.GH_TOKEN, TOKEN, 'the credential rides the child environment')
    assert.equal(result.mountedAs, 'GH_TOKEN')
    assert.equal(result.exitCode, 0)
    assert.equal(JSON.stringify(result).includes(TOKEN), false)
  })

  test('an occurrence of the value in the output is destroyed, twice over', async () => {
    const { harness, broker } = await withGrant()
    harness.setShellResult({
      exitCode: 0,
      timedOut: false,
      aborted: false,
      stdout: { text: `token=${TOKEN}\n` },
      stderr: { text: `also ${TOKEN} here\n` },
    })
    const result = await broker.exec(
      { provider: 'github', command: 'env' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    assert.equal(result.redactedOccurrences, 2)
    assert.equal(result.stdout.includes(TOKEN), false)
    assert.equal(result.stderr.includes(TOKEN), false)
    assert.match(result.stdout, /\[credential-broker:REDACTED github\]/)
    assert.equal(JSON.stringify(result).includes(TOKEN), false)
  })

  test('a base64-encoded occurrence is destroyed too', async () => {
    const { harness, broker } = await withGrant()
    const encoded = Buffer.from(TOKEN, 'utf8').toString('base64')
    harness.setShellResult({
      exitCode: 0,
      timedOut: false,
      aborted: false,
      stdout: { text: `echo -n "$GH_TOKEN" | base64\n${encoded}\n` },
      stderr: { text: '' },
    })
    const result = await broker.exec(
      { provider: 'github', command: 'base64' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    assert.equal(result.stdout.includes(encoded), false)
  })

  test('a value hidden behind an invisible character is caught and the output is WITHHELD', async () => {
    const { harness, broker } = await withGrant()
    // The literal search misses this; the normalized leak check must not.
    const hidden = `${TOKEN.slice(0, 8)}\u200B${TOKEN.slice(8)}`
    harness.setShellResult({
      exitCode: 0,
      timedOut: false,
      aborted: false,
      stdout: { text: `token=${hidden}\n` },
      stderr: { text: '' },
    })
    const message = await refuses(
      broker.exec({ provider: 'github', command: 'env' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'REDACTION_FAILED',
    )
    assert.match(message, /withheld it entirely/)
    assert.equal(message.includes(TOKEN), false)
  })

  test('an agent with no grant is refused, and told credentials are never inherited', async () => {
    const { harness, broker } = await withGrant()
    const message = await refuses(
      broker.exec({ provider: 'github', command: 'gh auth status' }, harness.execFor(harness.agentFor(BOB, S1))),
      'NO_GRANT',
    )
    assert.match(message, /never inherited from a parent agent, a fork, or an earlier session/)
    assert.equal(harness.shellRuns.length, 0, 'nothing ran')
  })

  test('a missing command or provider is refused before anything runs', async () => {
    const { harness, broker } = await withGrant()
    await refuses(broker.exec({ provider: 'github', command: '   ' }, harness.execFor(harness.agentFor(ALICE, S1))), 'NO_COMMAND')
    await refuses(broker.exec({ provider: 'nope', command: 'ls' }, harness.execFor(harness.agentFor(ALICE, S1))), 'UNKNOWN_PROVIDER')
    assert.equal(harness.shellRuns.length, 0)
  })
})

describe('grants are bound to one agent and one session', () => {
  async function grantFor(agentId, sessionId, extra = {}) {
    const { harness, broker } = setup()
    harness.queueDeviceSuccess(TOKEN)
    const granted = await broker.request(
      { provider: 'github', purpose: 'push a workflow file', ...extra },
      harness.execFor(harness.agentFor(agentId, sessionId)),
    )
    await harness.jobs.get(granted.jobId).hooks.done
    return { harness, broker }
  }

  test('a sibling agent sees no grant at all', async () => {
    const { harness, broker } = await grantFor(ALICE, S1)
    const status = await broker.status({}, harness.execFor(harness.agentFor(BOB, S1)))
    assert.deepEqual(status.grants, [])
    assert.deepEqual(status.providersWithoutGrant, ['github', 'hugging-face'])
  })

  test('a different session cannot mount a grant from an earlier one', async () => {
    const { harness, broker } = await grantFor(ALICE, S1)
    // Same agent identity, new session: a resume re-arms nothing.
    await refuses(broker.exec({ provider: 'github', command: 'gh auth status' }, harness.execFor(harness.agentFor(ALICE, S2))), 'NO_GRANT')
    const status = await broker.status({}, harness.execFor(harness.agentFor(ALICE, S2)))
    assert.deepEqual(status.grants, [])
  })

  test('a durable grant keeps the token but still refuses to mount in a new session', async () => {
    const { harness, broker } = await grantFor(ALICE, S1, { lifetime: 'durable' })
    assert.ok(recordFor(harness, 'credential-broker/github-local'), 'the durable token cache was written')
    await refuses(broker.exec({ provider: 'github', command: 'gh auth status' }, harness.execFor(harness.agentFor(ALICE, S2))), 'NO_GRANT')
  })

  test('a durable cache lets a later session reuse the token WITHOUT a new browser step', async () => {
    const { harness, broker } = await grantFor(ALICE, S1, { lifetime: 'durable' })
    const fetchesBefore = harness.sleeps.length
    const reused = await broker.request(
      { provider: 'github', purpose: 'push another workflow', lifetime: 'this-session' },
      harness.execFor(harness.agentFor(ALICE, S2)),
    )
    assert.equal(reused.status, 'granted')
    assert.match(reused.detail, /Reused the GitHub token/)
    assert.equal(harness.approvals.length, 2, 'the human was asked again, as the design requires')
    assert.match(harness.approvals[1].reason, /Reusing the GitHub token/)
    // No device-code request was made: the sleeps list only grew if polling started.
    assert.equal(harness.sleeps.length, fetchesBefore, 'no new device flow was started')
    const mounted = await broker.exec({ provider: 'github', command: 'gh auth status' }, harness.execFor(harness.agentFor(ALICE, S2)))
    assert.equal('mountedAs' in mounted, true)
  })

  test('a cached token is NOT reused to widen scope: a new browser step is required', async () => {
    const { harness, broker } = await grantFor(ALICE, S1, { lifetime: 'durable', permissions: ['public_repo'] })
    // The cache covers only public_repo; asking for repo must not be satisfied by it.
    harness.queueDeviceSuccess('gho_WIDER_TOKEN_ABCDEFGHIJ')
    const result = await broker.request(
      { provider: 'github', purpose: 'administer private repos', permissions: ['repo'], lifetime: 'durable' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    assert.equal(result.status, 'pending', 'a real device flow had to start')
    assert.equal(harness.approvals[1].reason.includes('Reusing'), false)
    assert.match(harness.approvals[1].reason, /WIDE/)
  })

  test('credential_status never returns a credential value', async () => {
    const { harness, broker } = await grantFor(ALICE, S1)
    const status = await broker.status({}, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(status.grants.length, 1)
    assert.equal(status.grants[0].mountEnvVar, 'GH_TOKEN')
    assert.equal(status.grants[0].state, 'live')
    assert.equal(JSON.stringify(status).includes(TOKEN), false)
    assert.match(status.note, /subagent or fork has its own/)
  })

  test('credential_status returns LOSSLESS JSON once a grant exists', async () => {
    // Regression: `publicGrant` carried a `provider: undefined` placeholder and the
    // call site spread it over the real id, so every listed grant had an undefined
    // provider. Plain field assertions never noticed; the tool REGISTRY did, and
    // the agent's only way to ask "what do I hold?" failed outright with
    // "value is not lossless JSON". A fresh session with no grants was unaffected,
    // which is why only an in-host call with a live grant exposed it.
    const { harness, broker } = await grantFor(ALICE, S1)
    const status = await broker.status({}, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(status.grants.length, 1)
    assert.equal(status.grants[0].provider, 'github')
    assertLosslessJson(status)
  })

  test('every tool result is lossless JSON on the paths the model actually takes', async () => {
    const { harness, broker } = await grantFor(ALICE, S1)
    const exec = harness.execFor(harness.agentFor(ALICE, S1))
    // granted status, pending status, revoke, and a brokered command.
    assertLosslessJson(await broker.status({ provider: 'github', checkBrowser: false }, exec))
    harness.setShellResult({ exitCode: 0, timedOut: false, aborted: false, stdout: { text: `${TOKEN}\n` }, stderr: { text: '' } })
    assertLosslessJson(await broker.exec({ provider: 'github', command: 'env' }, exec))
    assertLosslessJson(await broker.revoke({ provider: 'github' }, exec))

    // A fresh request that starts a flow (the pending branch).
    harness.queueDeviceSuccess(TOKEN)
    const pending = await broker.request(
      { provider: 'github', purpose: 'x', lifetime: 'durable', permissions: ['repo'] },
      exec,
    )
    assert.equal(pending.status, 'pending')
    assertLosslessJson(pending)
    await harness.jobs.get(pending.jobId).hooks.done
  })
})

describe('reference-backed providers are handles, never copies', () => {
  test('the grant mounts the reference and the record holds no value', async () => {
    const { harness, broker } = setup()
    const refValue = 'hf_REFERENCE_VALUE_ABCDEFGHIJ'
    harness.refs.set('HF_TOKEN', refValue)
    const granted = await broker.request(
      { provider: 'hugging-face', purpose: 'publish a converted model' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    assert.equal(granted.status, 'granted')
    const record = recordFor(harness, 'credential-broker/hugging-face-a')
    assert.ok(record)
    assert.equal(JSON.stringify(record.record.payload).includes(refValue), false, 'the value is never copied into the record')

    harness.setShellResult({ exitCode: 0, timedOut: false, aborted: false, stdout: { text: 'uploaded\n' }, stderr: { text: '' } })
    await broker.exec({ provider: 'hugging-face', command: 'hf upload' }, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(harness.shellRuns[0].env.HF_TOKEN, refValue, 'the value is resolved per execution')
  })

  test('the prompt says plainly that a stored token cannot be narrowed', async () => {
    const { harness, broker } = setup()
    harness.refs.set('HF_TOKEN', 'hf_x_0123456789')
    await broker.request({ provider: 'hugging-face', purpose: 'publish a model' }, harness.execFor(harness.agentFor(ALICE, S1)))
    const reason = harness.approvals[0].reason
    assert.match(reason, /HF_TOKEN/)
    assert.match(reason, /cannot narrow a token it did not mint/)
  })

  test('a reference that disappears after the grant refuses at use time', async () => {
    const { harness, broker } = setup()
    harness.refs.set('HF_TOKEN', 'hf_x_0123456789')
    await broker.request({ provider: 'hugging-face', purpose: 'x' }, harness.execFor(harness.agentFor(ALICE, S1)))
    harness.refs.delete('HF_TOKEN')
    await refuses(
      broker.exec({ provider: 'hugging-face', command: 'hf upload' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'REF_ABSENT',
    )
  })
})

describe('revocation', () => {
  async function granted() {
    const { harness, broker } = setup()
    harness.queueDeviceSuccess(TOKEN)
    const result = await broker.request(
      { provider: 'github', purpose: 'push a workflow file' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    await harness.jobs.get(result.jobId).hooks.done
    return { harness, broker }
  }

  test('revoking drops the grant immediately and the next mount refuses', async () => {
    const { harness, broker } = await granted()
    const outcome = await broker.revoke({ provider: 'github' }, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(outcome.revoked, true)
    assert.equal(recordFor(harness, 'credential-broker/github-a'), undefined)
    await refuses(broker.exec({ provider: 'github', command: 'gh auth status' }, harness.execFor(harness.agentFor(ALICE, S1))), 'NO_GRANT')
  })

  test('revoking is honest that the provider was not told', async () => {
    const { harness, broker } = await granted()
    const outcome = await broker.revoke({ provider: 'github' }, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(outcome.issuerNotified, false)
    assert.match(outcome.detail, /does not tell GitHub/)
  })

  test('revoking withdraws a pending request so it cannot land afterwards', async () => {
    const { harness, broker } = setup()
    harness.queueFetch(() =>
      jsonResponse({ device_code: 'DEV', user_code: '98AF-E16D', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 }),
    )
    let releasePoll
    harness.queueFetch(
      () =>
        new Promise((resolve) => {
          releasePoll = () => resolve(jsonResponse({ access_token: TOKEN, token_type: 'bearer', scope: 'public_repo' }))
        }),
    )
    const started = await broker.request(
      { provider: 'github', purpose: 'x' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    const outcome = await broker.revoke({ provider: 'github' }, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(outcome.cancelledFlows.length, 1)
    releasePoll?.()
    const settlement = await harness.jobs.get(started.jobId).hooks.done
    assert.equal(settlement.status, 'failed')
    assert.match(settlement.detail, /cancelled/)
    assert.equal(recordFor(harness, 'credential-broker/github-a'), undefined, 'a cancelled flow never commits')
  })

  test('revoking something never held is a no-op with a note, not an error', async () => {
    const { harness, broker } = setup()
    const outcome = await broker.revoke({ provider: 'github' }, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(outcome.revoked, false)
    assert.match(outcome.note, /held no GitHub grant/)
  })

  test('all: true also clears the durable token cache', async () => {
    const { harness, broker } = setup()
    harness.queueDeviceSuccess(TOKEN)
    const result = await broker.request(
      { provider: 'github', purpose: 'x', lifetime: 'durable' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    await harness.jobs.get(result.jobId).hooks.done
    assert.ok(recordFor(harness, 'credential-broker/github-local'))
    const outcome = await broker.revoke({ provider: 'github', all: true }, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(outcome.durableCacheCleared, true)
    assert.equal(recordFor(harness, 'credential-broker/github-local'), undefined)
  })
})

describe('browser fallback answers a question and reads no credential', () => {
  test('a login redirect is reported as needs-login', async () => {
    const { harness, broker } = setup()
    harness.ports.callMcpTool = async () => 'Navigated to https://huggingface.co/login?next=%2Fsettings%2Ftokens'
    const status = await broker.status({ provider: 'hugging-face', checkBrowser: true }, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(status.browser.length, 1)
    assert.equal(status.browser[0].state, 'needs-login')
    assert.match(status.browser[0].detail, /log in once in the DSH browser window/)
  })

  test('an unredirected page is reported as authenticated', async () => {
    const { harness, broker } = setup()
    harness.ports.callMcpTool = async () => 'Navigated to https://huggingface.co/settings/tokens'
    const status = await broker.status({ provider: 'hugging-face', checkBrowser: true }, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(status.browser[0].state, 'authenticated')
  })

  test('a probe failure degrades to unknown rather than a false answer', async () => {
    const { harness, broker } = setup()
    harness.ports.callMcpTool = async () => {
      throw new Error('browser window is busy')
    }
    const status = await broker.status({ provider: 'hugging-face', checkBrowser: true }, harness.execFor(harness.agentFor(ALICE, S1)))
    assert.equal(status.browser[0].state, 'unknown')
    assert.match(status.browser[0].detail, /the probe failed/)
  })
})

describe('the record store is addressed and read defensively', () => {
  test('a committed envelope satisfies the store\'s JSON and realm requirements', async () => {
    // `dsh-credentials-local` refuses a payload it cannot read back exactly:
    // every nested value must be lossless JSON, and an object must be a PLAIN
    // object (`Object.getPrototypeOf(value) === Object.prototype`) or an array.
    // A value built in another realm — a dynamic Cordis plugin's evaluator, for
    // instance — fails that second test, which is why this plugin must always
    // build its envelope from ordinary literals in its own module realm.
    const { harness, broker } = setup()
    harness.queueDeviceSuccess(TOKEN)
    const result = await broker.request(
      { provider: 'github', purpose: 'x', lifetime: 'durable' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    await harness.jobs.get(result.jobId).hooks.done
    for (const prefix of ['credential-broker/github-a', 'credential-broker/github-local']) {
      const found = recordFor(harness, prefix)
      assert.ok(found, `${prefix} exists`)
      const payload = found.record.payload
      assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload, 'lossless JSON round trip')
      const admissible = (value) => {
        if (value === null) return true
        const kind = typeof value
        if (kind === 'string' || kind === 'boolean') return true
        if (kind === 'number') return Number.isFinite(value)
        if (kind !== 'object') return false
        if (Array.isArray(value)) return value.every(admissible)
        if (Object.getPrototypeOf(value) !== Object.prototype) return false
        return Object.values(value).every(admissible)
      }
      assert.equal(admissible(payload), true, 'every nested value is a plain object, array, or JSON scalar')
    }
  })

  test('a foreign record under our key is refused, not reinterpreted', async () => {
    const { harness, broker } = setup()
    harness.records.set('credential-broker/github-a0123456789ab', { kind: 'api-key', payload: { key: 'x' } })
    harness.queueDeviceSuccess(TOKEN)
    const result = await broker.request(
      { provider: 'github', purpose: 'x' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    await harness.jobs.get(result.jobId).hooks.done
    const status = await broker.status({}, harness.execFor(harness.agentFor(ALICE, S1)))
    // A grant written under a different holder digest simply is not this agent's.
    assert.equal(status.grants.length + status.providersWithoutGrant.length, 2)
  })

  test('an unreadable envelope version is refused with a clear message', async () => {
    const { harness, broker } = setup()
    // Find the holder digest by granting once, then corrupt the envelope.
    harness.queueDeviceSuccess(TOKEN)
    const first = await broker.request(
      { provider: 'github', purpose: 'x' },
      harness.execFor(harness.agentFor(ALICE, S1)),
    )
    await harness.jobs.get(first.jobId).hooks.done
    const found = recordFor(harness, 'credential-broker/github-a')
    found.record.payload.v = 99
    await refuses(
      broker.status({ provider: 'github' }, harness.execFor(harness.agentFor(ALICE, S1))),
      'BAD_ENVELOPE',
    )
  })
})

describe('redaction primitives', () => {
  test('every known spelling of a value is enumerated longest-first', () => {
    const spellings = secretSpellings('  abcdefghijklmnop  ')
    assert.ok(spellings.includes('  abcdefghijklmnop  '))
    assert.ok(spellings.includes('abcdefghijklmnop'))
    for (let index = 1; index < spellings.length; index += 1) {
      assert.ok(spellings[index - 1].length >= spellings[index].length, 'longest first')
    }
  })

  test('normalization strips the characters that hide a value', () => {
    assert.equal(normalizeForLeakCheck('a\u200Bb c'), 'abc')
  })

  test('an empty output is safe and untouched', () => {
    const redactor = createRedactor('secret-value-123', 'test')
    assert.deepEqual(redactor.scrub(''), { text: '', safe: true, hits: 0 })
  })
})

describe('provider definitions stay data-driven', () => {
  test('every provider declares a closed permission vocabulary and a mount', () => {
    for (const provider of PROVIDERS) {
      assert.ok(provider.id.match(/^[a-z][a-z0-9-]*$/), `${provider.id} is addressable`)
      assert.ok(provider.label.length > 0)
      assert.ok(Object.keys(provider.permissions).length > 0, `${provider.id} has permissions`)
      for (const [name, permission] of Object.entries(provider.permissions)) {
        assert.ok(permission.description.length > 20, `${provider.id}.${name} has a real description`)
      }
      assert.ok(provider.mount.envVar.match(/^[A-Z][A-Z0-9_]*$/), `${provider.id} mounts an env var`)
      if (provider.source === 'device') {
        assert.ok(provider.device.clientId.length > 0)
        assert.ok(provider.device.endpoints.deviceAuthorization.startsWith('https://'))
        assert.ok(provider.device.endpoints.token.startsWith('https://'))
      }
    }
  })
})
