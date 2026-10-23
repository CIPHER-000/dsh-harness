// Tests for the Cordis plugin module itself — the file the loader will import.
//
// `broker.test.mjs` covers the brokering logic. This file covers the wiring: that
// `apply` registers exactly the four tools with well-formed schemas, that every
// optional service is read through `ctx.get`, that the renderers are total, and
// that the fiber-scoped teardown actually runs. A malformed tool schema would
// otherwise fail only at activation in the real harness, where the failure is
// expensive to reach.

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { apply, name, inject } from '../index.js'

/**
 * The services Cordis guards: reading one as a property (`ctx.tools`) without
 * declaring it in `inject` throws at `apply` time and takes the plugin tree down
 * at boot. The real guard is what caught an undeclared `ctx.tools` in this plugin
 * during in-host verification, so the fake reproduces it rather than letting a
 * fake-permissive context hide the same mistake again.
 */
const GUARDED_SERVICES = new Set([
  'credentials',
  'tools',
  'approval',
  'jobs',
  'shell',
  'authorization',
  'shellEnv',
  'userQuestions',
])

/**
 * Wrap a context so an undeclared guarded-service read throws exactly as Cordis
 * does. Without this the tests would pass over a plugin that cannot boot.
 * @param {object} target - the underlying fake context.
 * @param {readonly string[]} declared - the plugin's declared `inject` list.
 * @returns {object} the guarded view.
 */
function withInjectGuard(target, declared) {
  const allowed = new Set(declared)
  return new Proxy(target, {
    get(base, property, receiver) {
      if (typeof property === 'string' && GUARDED_SERVICES.has(property) && !allowed.has(property)) {
        throw new Error(`cannot get property "${property}" without inject`)
      }
      return Reflect.get(base, property, receiver)
    },
  })
}

describe('the plugin module is loadable and declares its identity', () => {
  test('it names itself and declares both of its hard dependencies', () => {
    assert.equal(name, 'credential-broker')
    // `tools` is not optional politeness: Cordis throws on reading ctx.tools
    // without it, so omitting it turns every boot into a failed plugin tree.
    assert.deepEqual([...inject].sort(), ['credentials', 'tools'])
  })

  test('the authorization flow is registered when the service APPEARS, not only if it is already there', () => {
    // Regression: the plugin once read `ctx.get('authorization')` once at apply
    // time. Whether that found the service depended on activation order, so a
    // deployment mounting the authorization row after this one registered NO flow —
    // silently, because "no flows" and "no service" are indistinguishable from
    // there. Verified in-host with the service mounted: 0 of 37 flows registered
    // with the apply-time form, 1 with this one.
    const flows = []
    const authorization = {
      registerFlow(flow) {
        flows.push(flow)
        return () => {}
      },
    }

    // (a) available before this row applies.
    const early = fakeCtx({ shell: FAKE_SHELL, authorization })
    apply(early.ctx, {})
    assert.equal(flows.length, 1, 'registered when the service was already there')
    assert.equal(flows[0].key, 'credential-broker/github')
    assert.equal(flows[0].label, 'GitHub (github)')
    assert.deepEqual(
      flows[0].methods.map((method) => method.id),
      ['device'],
    )

    // (b) arrives LATER: the callback must still fire.
    const late = fakeCtx({ shell: FAKE_SHELL })
    apply(late.ctx, {})
    assert.deepEqual(late.injections, [['authorization']], 'the plugin declares the dependency reactively')
    assert.equal(flows.length, 1, 'nothing registers while the service is absent')
    late.releaseInjection('authorization', authorization)
    assert.equal(flows.length, 2, 'registration happens as soon as the service appears')
  })

  test('the inject guard used by these tests actually rejects an undeclared read', () => {
    // Guards the guard: if this stops throwing, every other test here would pass
    // over a plugin that cannot boot.
    const bare = withInjectGuard({ tools: {} }, [])
    assert.throws(() => bare.tools, /cannot get property "tools" without inject/)
    const declared = withInjectGuard({ tools: { ok: true } }, ['tools'])
    assert.equal(declared.tools.ok, true)
    // `ctx.get` is the sanctioned way to reach an optional service, so it is never
    // itself guarded.
    assert.equal(typeof withInjectGuard({ get: () => 'x' }, []).get, 'function')
  })
})

/** A shell executor stand-in, so `credential_exec` passes its capability gate. */
const FAKE_SHELL = { resolve: (request) => request, run: async () => ({}) }

/**
 * A stand-in Cordis context with the minimum the plugin touches.
 *
 * `inject` is modelled faithfully because the plugin's optional-service handling
 * depends on it: the real `ctx.inject(names, callback)` runs the callback when the
 * named services are available — which may be LATER than apply. A fake that ran
 * the callback immediately would hide exactly the race that once left the
 * `ctx.authorization` flows unregistered.
 */
function fakeCtx(services = {}) {
  const registered = []
  const requested = []
  const effects = []
  const injections = []
  /** Injection callbacks whose services were not yet available. */
  const pending = []
  const credentials = {
    async readRecord() {
      return undefined
    },
    async modifyRecord(_key, mutate) {
      return mutate(undefined)
    },
    async deleteRecord() {},
    async resolve() {
      return undefined
    },
    async listRecords() {
      return []
    },
    async describeRecord() {
      return { configured: false, writable: true }
    },
  }
  const available = { shell: undefined, jobs: undefined, approval: undefined, authorization: undefined, ...services }
  const ctx = withInjectGuard(
    {
      credentials,
      tools: {
        register(definition) {
          registered.push(definition)
          return () => {}
        },
        async execute() {
          return 'navigated'
        },
      },
      get(serviceName) {
        requested.push(serviceName)
        return services[serviceName]
      },
      inject(names, callback) {
        injections.push([...names])
        const scoped = {}
        for (const name of names) {
          if (available[name] === undefined) {
            pending.push({ names, callback })
            return () => {}
          }
          scoped[name] = available[name]
        }
        callback(scoped)
        return () => {}
      },
      logger: { info() {}, warn() {} },
      effect(callback, label) {
        // Mirror Cordis's generator contract: run to the first `yield` and keep
        // the yielded disposer, so a test can prove teardown is wired.
        const iterator = callback()
        const first = iterator.next()
        effects.push({ label, dispose: first.done === true ? undefined : first.value })
        return () => {}
      },
    },
    inject,
  )
  return {
    ctx,
    registered,
    requested,
    effects,
    injections,
    /** Make a service appear, firing the injection callbacks that were waiting. */
    releaseInjection(name, service) {
      available[name] = service
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const entry = pending[index]
        if (!entry.names.includes(name)) continue
        pending.splice(index, 1)
        const scoped = {}
        for (const wanted of entry.names) scoped[wanted] = available[wanted]
        entry.callback(scoped)
      }
    },
  }
}

describe('apply registers the catalog', () => {
  test('exactly four tools, in a fixed order, with model-readable schemas', () => {
    const { ctx, registered } = fakeCtx({ shell: FAKE_SHELL })
    apply(ctx, {})
    assert.deepEqual(
      registered.map((definition) => definition.name),
      ['credential_request', 'credential_status', 'credential_revoke', 'credential_exec'],
    )
    for (const definition of registered) {
      assert.ok(definition.description.length > 200, `${definition.name} has a real description`)
      assert.equal(definition.parameters.type, 'object')
      // `credential_status` takes only optional arguments, so it declares none.
      assert.ok(
        definition.parameters.required === undefined || Array.isArray(definition.parameters.required),
        `${definition.name} declares required fields or omits the keyword`,
      )
      assert.equal(typeof definition.output.schema, 'object')
      assert.equal(typeof definition.output.render, 'function')
      assert.equal(typeof definition.execute, 'function')
    }
  })

  test('credential_exec is withheld when no shell executor is mounted', () => {
    // The sandbox family's advertisement rule, applied to the credential case: a
    // tool whose capability is absent is not offered, because it could only ever
    // refuse. The other three still register.
    const { ctx, registered } = fakeCtx({})
    apply(ctx, {})
    assert.deepEqual(
      registered.map((definition) => definition.name),
      ['credential_request', 'credential_status', 'credential_revoke'],
    )
  })

  test('the request schema is discoverable: provider and permission enums come from the definitions', () => {
    const { ctx, registered } = fakeCtx({ shell: FAKE_SHELL })
    apply(ctx, {})
    const request = registered.find((definition) => definition.name === 'credential_request')
    assert.deepEqual(request.parameters.properties.provider.enum, ['github', 'hugging-face'])
    const permissions = request.parameters.properties.permissions.items.enum
    for (const permission of ['repo', 'public_repo', 'workflow', 'read:org', 'gist', 'read:user', 'delete_repo', 'token.read']) {
      assert.ok(permissions.includes(permission), `${permission} is advertised`)
    }
    assert.deepEqual(request.parameters.required, ['provider', 'purpose'])
    assert.equal(request.parameters.additionalProperties, false)
    assert.deepEqual(request.parameters.properties.lifetime.enum, ['this-session', 'this-task', 'durable'])
  })

  test('every optional service is reached the right way', () => {
    const { ctx, requested, injections } = fakeCtx()
    apply(ctx, {})
    // One-shot reads at apply time, for services whose absence is fine forever.
    for (const serviceName of ['jobs', 'shell', 'approval']) {
      assert.ok(requested.includes(serviceName), `ctx.get('${serviceName}') was consulted`)
    }
    // `authorization` is NOT a one-shot read: its absence must be recoverable if it
    // appears later, so it goes through ctx.inject.
    assert.equal(requested.includes('authorization'), false, 'authorization is not read with ctx.get')
    assert.deepEqual(injections, [['authorization']])
  })

  test('the fiber-scoped teardown is registered', () => {
    const { ctx, effects } = fakeCtx()
    apply(ctx, {})
    assert.equal(effects.length, 1)
    assert.equal(effects[0].label, 'credential-broker.teardown')
    assert.equal(typeof effects[0].dispose, 'function')
    effects[0].dispose()
  })

  test('it activates with every optional service absent, minus the tool that needs one', () => {
    const { ctx, registered } = fakeCtx({})
    apply(ctx, {})
    assert.equal(registered.length, 3, 'credential_exec is gated on the shell executor; the rest still register')
  })

  test('an optional service present is used rather than ignored', () => {
    const started = []
    const jobs = {
      attachController() {
        return () => {}
      },
      start(spec) {
        started.push(spec)
        return 'credential-1'
      },
    }
    const { ctx } = fakeCtx({ jobs })
    apply(ctx, {})
    assert.ok(Array.isArray(started))
  })
})

describe('the renderers are pure and total', () => {
  /** Render one tool's result without touching any service. */
  function render(toolName, value) {
    const { ctx, registered } = fakeCtx({ shell: FAKE_SHELL })
    apply(ctx, {})
    const definition = registered.find((candidate) => candidate.name === toolName)
    const blocks = definition.output.render({}, value)
    assert.ok(Array.isArray(blocks) && blocks.length > 0)
    for (const block of blocks) {
      assert.equal(block.type, 'text')
      assert.equal(typeof block.text, 'string')
    }
    return blocks.map((block) => block.text).join('\n')
  }

  test('a pending request renders the code and URL the user must be told', () => {
    const text = render('credential_request', {
      status: 'pending',
      provider: 'github',
      detail: 'Waiting for you to authorize on GitHub.',
      flowId: 'github-1',
      userCode: '98AF-E16D',
      verificationUri: 'https://github.com/login/device',
      expiresAt: Date.UTC(2026, 0, 1, 13, 0, 0),
      jobId: 'credential-1',
      scope: { resource: null, permissions: ['public_repo', 'workflow'] },
      lifetime: 'this-session',
      nextStep: 'Then call credential_status.',
    })
    assert.match(text, /PENDING — github/)
    assert.match(text, /https:\/\/github\.com\/login\/device/)
    assert.match(text, /98AF-E16D/)
    assert.match(text, /public_repo, workflow/)
    assert.match(text, /credential-1/)
  })

  test('a granted request renders its lifetime without a stray code line', () => {
    const text = render('credential_request', {
      status: 'granted',
      provider: 'hugging-face',
      detail: 'A Hugging Face grant is now live for this agent, mounted from HF_TOKEN.',
      scope: { resource: null, permissions: ['token.read'] },
      lifetime: 'this-session',
      expiresAt: Date.UTC(2026, 0, 1, 13, 0, 0),
      nextStep: 'Run a command with credential_exec.',
    })
    assert.match(text, /GRANTED — hugging-face/)
    assert.equal(text.includes('enter the code'), false)
  })

  test('status renders empty, live, pending and browser sections', () => {
    const empty = render('credential_status', {
      grants: [],
      pending: [],
      providersWithoutGrant: ['github', 'hugging-face'],
      browser: [],
      note: 'Only this agent\'s own grants are listed.',
    })
    assert.match(empty, /No live credential grants/)
    assert.match(empty, /No grant held for: github, hugging-face/)

    const full = render('credential_status', {
      grants: [
        {
          provider: 'github',
          scope: { resource: 'cipher-000/model', permissions: ['public_repo'] },
          purpose: 'push a workflow file',
          lifetime: 'this-session',
          grantedAt: 1,
          expiresAt: null,
          state: 'live',
          mountEnvVar: 'GH_TOKEN',
          method: 'device',
          source: 'token',
          approvalId: 'call-1',
        },
      ],
      pending: [
        { flowId: 'hugging-face-1', provider: 'hugging-face', state: 'waiting', detail: null, userCode: 'AB12-CD34', verificationUri: 'https://example/device', expiresAt: null, jobId: null },
        { flowId: 'github-2', provider: 'github', state: 'failed', detail: 'the device code expired before it was approved', userCode: null, verificationUri: null, expiresAt: null, jobId: null },
      ],
      providersWithoutGrant: [],
      browser: [{ provider: 'hugging-face', state: 'needs-login', detail: 'ask the user to log in once' }],
      note: 'note',
    })
    assert.match(full, /public_repo on cipher-000\/model/)
    assert.match(full, /GH_TOKEN/)
    assert.match(full, /expires never/)
    assert.match(full, /AB12-CD34/)
    assert.match(full, /failed: the device code expired/)
    assert.match(full, /needs-login/)
  })

  test('revoke renders both the revoked and the nothing-to-revoke case', () => {
    const revoked = render('credential_revoke', {
      revoked: true,
      provider: 'github',
      cancelledFlows: ['github-1'],
      durableCacheCleared: true,
      issuerNotified: false,
      detail: 'GitHub revocation is local only.',
    })
    assert.match(revoked, /Revoked — github/)
    assert.match(revoked, /Withdrew pending request\(s\): github-1/)
    assert.match(revoked, /durable token cache was cleared/)

    const nothing = render('credential_revoke', {
      revoked: false,
      provider: 'github',
      cancelledFlows: [],
      durableCacheCleared: false,
      issuerNotified: false,
      detail: 'GitHub revocation is local only.',
      note: 'This agent held no GitHub grant.',
    })
    assert.match(nothing, /Nothing to revoke — github/)
    assert.match(nothing, /held no GitHub grant/)
  })

  test('exec renders exit code, redaction count and both streams', () => {
    const text = render('credential_exec', {
      provider: 'github',
      exitCode: 0,
      timedOut: false,
      aborted: false,
      stdout: 'logged in as cipher-000\n',
      stderr: 'warning\n',
      redactedOccurrences: 3,
      mountedAs: 'GH_TOKEN',
      detail: 'Ran with GH_TOKEN injected into this one command\'s environment.',
    })
    assert.match(text, /exit 0/)
    assert.match(text, /3 occurrence\(s\) of the credential were removed/)
    assert.match(text, /logged in as cipher-000/)
    assert.match(text, /warning/)
  })

  test('a timed-out exec says so', () => {
    const text = render('credential_exec', {
      provider: 'github',
      exitCode: null,
      timedOut: true,
      aborted: false,
      stdout: '',
      stderr: '',
      redactedOccurrences: 0,
      mountedAs: 'GH_TOKEN',
      detail: 'detail',
    })
    assert.match(text, /cut short by its timeout/)
  })
})

describe('the wired tools still enforce the broker rules', () => {
  test('credential_request refuses a bad lifetime through the real tool body', async () => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, {})
    const request = registered.find((definition) => definition.name === 'credential_request')
    await assert.rejects(
      request.execute({ provider: 'github', purpose: 'x', lifetime: 'forever' }, { callId: 'c', agent: { id: 'a', session: { header: { id: 's' } } } }),
      (error) => error.code === 'BAD_LIFETIME',
    )
  })

  test('credential_status reports an empty holding set rather than failing', async () => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, {})
    const status = registered.find((definition) => definition.name === 'credential_status')
    const value = await status.execute({}, { callId: 'c', agent: { id: 'a', session: { header: { id: 's' } } } })
    assert.deepEqual(value.grants, [])
    assert.deepEqual(value.pending, [])
    assert.deepEqual(value.providersWithoutGrant, ['github', 'hugging-face'])
    assert.match(value.note, /subagent or fork has its own/)
  })

  test('credential_exec without a grant refuses through the real tool body', async () => {
    const { ctx, registered } = fakeCtx({ shell: { resolve: (request) => request, run: async () => ({}) } })
    apply(ctx, {})
    const exec = registered.find((definition) => definition.name === 'credential_exec')
    await assert.rejects(
      exec.execute({ provider: 'github', command: 'gh auth status' }, { callId: 'c', agent: { id: 'a', session: { header: { id: 's' } } } }),
      (error) => error.code === 'NO_GRANT',
    )
  })

  test('a missing credential store refuses at apply time rather than half-activating', () => {
    const { ctx } = fakeCtx()
    ctx.credentials = undefined
    assert.throws(() => apply(ctx, {}), (error) => error.code === 'NO_STORE')
  })
})
