// A stand-in harness for the broker's tests.
//
// The broker talks to the world only through `ports`, so these fakes are the
// whole environment: an in-memory credential store with the seam's real
// read/modify/delete contract, a scriptable approval channel, a job registry, a
// shell executor, and a queue of scripted HTTP responses. That is what makes the
// failure modes — a denial, a disabled approval policy, an expired device code, a
// scope-escalation attempt — plain function calls with deterministic outcomes,
// rather than an integration test that needs a real provider, a real human and a
// real clock.

/** One HTTP response shaped like the subset of `Response` the broker reads. */
export function jsonResponse(body) {
  return { async json() { return body } }
}

/**
 * Build one fake harness.
 * @param {object} [options] - initial scripted state.
 * @returns {object} the ports plus test controls.
 */
export function createFakeHarness(options = {}) {
  /** @type {Map<string, {kind: string, payload: unknown}>} */
  const records = new Map()
  /** @type {Map<string, string>} */
  const refs = new Map()
  /** Every approval request the broker raised, in order. */
  const approvals = []
  /** @type {Map<string, {spec: object, hooks: object}>} */
  const jobs = new Map()
  /** Every shell spec the broker ran. */
  const shellRuns = []
  /** @type {((url: string, init: object) => object)[]} */
  const fetchQueue = []
  /** Sleeping is recorded, never performed. */
  const sleeps = []

  let approvalOutcome = options.approvalOutcome ?? 'allowed-once'
  let policy = options.policy ?? 'ask'
  let clock = Date.UTC(2026, 0, 1, 12, 0, 0)
  let shellResult = options.shellResult ?? { exitCode: 0, timedOut: false, aborted: false, stdout: { text: '' }, stderr: { text: '' } }
  let jobsAvailable = options.jobs !== false

  const credentials = {
    async readRecord(key) {
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      const current = records.get(key)
      const next = await mutate(current)
      if (next === undefined) return current
      records.set(key, next)
      return next
    },
    async deleteRecord(key) {
      records.delete(key)
    },
    async resolve(name) {
      const value = refs.get(name)
      return value === undefined ? undefined : { value, source: 'file' }
    },
    async listRecords() {
      return [...records.entries()].map(([key, record]) => ({ key, kind: record.kind }))
    },
    async describeRecord(key) {
      return { configured: records.has(key), kind: records.get(key)?.kind, writable: true }
    },
  }

  const jobsPort = {
    start(spec) {
      const id = `credential-${jobs.size + 1}`
      const hooks = spec.run()
      jobs.set(id, { spec, hooks })
      return id
    },
  }

  const shell = {
    resolve(request) {
      return { workdir: 'C:/workspace', timeoutMs: 120000, ...request }
    },
    async run(spec) {
      shellRuns.push(spec)
      return shellResult
    },
  }

  return {
    ports: {
      credentials,
      logger: { info() {}, warn() {} },
      providers: options.providers,
      // The real RFC 8628 numbers. Nothing waits on them: `sleep` below records
      // the interval and returns immediately, so a test can assert the protocol's
      // backoff arithmetic without spending wall-clock seconds on it.
      config: { defaultPollIntervalMs: 5000, slowDownIncrementMs: 5000, ...(options.config ?? {}) },
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      fetchImpl: async (url, init) => {
        const handler = fetchQueue.shift()
        if (handler === undefined) throw new Error(`no scripted response left for ${url}`)
        return handler(url, init)
      },
      approvalRequest: async (request) => {
        approvals.push(request)
        return approvalOutcome
      },
      approvalPolicy: () => policy,
      ...(jobsAvailable ? { jobs: jobsPort } : {}),
      shell,
    },
    // ── test controls ───────────────────────────────────────────────────────
    records,
    refs,
    approvals,
    jobs,
    shellRuns,
    sleeps,
    setApprovalOutcome(outcome) {
      approvalOutcome = outcome
    },
    setPolicy(next) {
      policy = next
    },
    setShellResult(next) {
      shellResult = next
    },
    disableJobs() {
      jobsAvailable = false
      delete this.ports.jobs
    },
    advance(ms) {
      clock += ms
    },
    now: () => clock,
    queueFetch(handler) {
      fetchQueue.push(handler)
    },
    /** Script one complete successful device authorization. */
    queueDeviceSuccess(token = 'gho_SECRET_TOKEN_VALUE', intervalSeconds = 1) {
      fetchQueue.push(() => jsonResponse({ device_code: 'DEV-CODE', user_code: '98AF-E16D', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: intervalSeconds }))
      fetchQueue.push(() => jsonResponse({ access_token: token, token_type: 'bearer', scope: 'public_repo workflow read:org' }))
      return token
    },
    /** The agent identity shape the harness supplies to a tool call. */
    agentFor(id, sessionId) {
      return { id, session: { header: { id: sessionId } } }
    },
    /** One tool execution context, as `ctx.tools` would hand it to a tool body. */
    execFor(agent, callId = 'call-1') {
      return { callId, name: 'credential_request', agent, signal: new AbortController().signal }
    },
  }
}
