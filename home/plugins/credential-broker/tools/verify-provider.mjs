// Manual verification: does the real provider accept our device-flow request?
//
// This is deliberately NOT part of `npm test`. It talks to the live provider, so
// it is neither hermetic nor safe to run in a loop. Run it by hand when you add a
// provider or suspect its endpoints/client id have drifted:
//
//   node tools/verify-provider.mjs github
//
// What it proves, in order:
//   1. the client id is accepted and a device code is issued;
//   2. the verification URI and user code a human needs come back in the shape
//      the broker parses;
//   3. one poll of the token endpoint returns `authorization_pending`, so the
//      polling path and its error-code parsing work against the provider's real
//      responses.
//
// What it does NOT do: authorize anything. Nobody enters the code, so no token is
// ever issued — the pending code simply expires. That last step needs a human at
// the provider's site, which is the whole point of the flow. Nothing here prints
// a device code, a user code, or a token.

import { PROVIDERS, indexProviders } from '../providers.js'

const providerId = process.argv[2] ?? 'github'
const provider = indexProviders().get(providerId)
if (provider === undefined) {
  console.error(`unknown provider "${providerId}"; known: ${PROVIDERS.map((candidate) => candidate.id).join(', ')}`)
  process.exit(2)
}
if (provider.source !== 'device') {
  console.error(`provider "${providerId}" uses source "${provider.source}", not a device flow; nothing to verify here`)
  process.exit(2)
}

const device = provider.device
const headers = { ...(device.headers ?? {}), 'Content-Type': 'application/x-www-form-urlencoded' }
// The narrowest useful set: enough to write a workflow file, nothing account-wide.
const scopes = (provider.defaultPermissions ?? []).map((permission) => provider.permissions[permission].native).flat()

function show(label, value) {
  console.log(`  ${label}: ${value}`)
}

console.log(`Verifying ${provider.label} device flow (client id ${device.clientId.slice(0, 6)}…, scopes ${scopes.join(' ') || '(none)'})`)

let start
try {
  const response = await fetch(device.endpoints.deviceAuthorization, {
    method: 'POST',
    headers,
    body: new URLSearchParams({ client_id: device.clientId, scope: scopes.join(device.scopeSeparator ?? ' ') }),
    signal: AbortSignal.timeout(30000),
  })
  start = await response.json()
  show('HTTP', `${response.status} ${response.statusText}`)
} catch (error) {
  console.error(`FAILED to reach ${device.endpoints.deviceAuthorization}: ${error?.message ?? String(error)}`)
  process.exit(1)
}

// A refusal here is the answer we came for: it would mean the public client id no
// longer works and the user must register an OAuth app.
if (typeof start?.device_code !== 'string' || typeof start?.user_code !== 'string') {
  console.error('FAILED: the provider did not issue a device code.')
  console.error(`  error: ${start?.error ?? '(none)'}`)
  console.error(`  description: ${start?.error_description ?? '(none)'}`)
  console.error('  ACTION REQUIRED: the default client id is no longer usable. Register a GitHub OAuth app')
  console.error('  with device flow enabled and set `device.clientId` in providers.js.')
  process.exit(1)
}

console.log('  1. device code issued')
show('device_code', `present, ${start.device_code.length} chars (not printed)`)
show('user_code', `present, ${start.user_code.length} chars (not printed)`)
show('verification_uri', String(start.verification_uri ?? device.verificationUri))
show('expires_in', `${String(start.expires_in)}s`)
show('interval', `${String(start.interval)}s`)

// One poll, to read the provider's real "not yet" response rather than trusting
// the documentation for it. `nonstd` is the interesting one: if a provider ever
// answered with a success here, that would be a protocol surprise worth knowing.
let poll
try {
  const response = await fetch(device.endpoints.token, {
    method: 'POST',
    headers,
    body: new URLSearchParams({
      client_id: device.clientId,
      device_code: start.device_code,
      grant_type: device.grantType,
    }),
    signal: AbortSignal.timeout(30000),
  })
  poll = await response.json()
  show('poll HTTP', `${response.status} ${response.statusText}`)
} catch (error) {
  console.error(`FAILED to poll ${device.endpoints.token}: ${error?.message ?? String(error)}`)
  process.exit(1)
}

if (typeof poll?.access_token === 'string') {
  console.error('UNEXPECTED: the token endpoint issued a token for an unauthorized device code.')
  console.error('  The value is NOT printed. Treat this as a protocol change and re-read RFC 8628.')
  process.exit(1)
}

show('poll error', String(poll?.error ?? '(none)'))
show('poll description', String(poll?.error_description ?? '(none)'))
const pendingErrors = ['authorization_pending', 'slow_down']
if (pendingErrors.includes(poll?.error)) {
  console.log('  3. the poll reports the expected not-yet-authorized state')
} else {
  console.error(`NOTE: the poll reported "${String(poll?.error)}", which is not one of ${pendingErrors.join('/')}.`)
  console.error('  The broker treats an unrecognised error as a protocol failure and fails the flow.')
  process.exit(1)
}

console.log('')
console.log('PASS — the flow starts and polls against the live provider. Nobody authorized it,')
console.log('so no token was issued and the pending code will simply expire.')
