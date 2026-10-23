# dsh-credential-broker

Credential brokering and OAuth 2.0 device flow for DSH.

An agent can drive a browser and call APIs. It still cannot *authenticate as you* —
that is the security model, and it stays. What this plugin adds is a **sanctioned
way for you to hand one agent a named, scoped, expiring, revocable credential
without pasting a secret into chat and without the value ever becoming part of the
conversation.**

Mounted from the home patch layer (`~/.dsh/cordis.patch.yml`, row
`credential-broker`) as an out-of-tree host plugin, the same way `browser-lease`
is.

---

## For a future agent: which mechanism do I use?

Pick by **what you are trying to obtain**, not by what is convenient.

### 1. A third-party credential the user already has in the harness store → use a **reference**

If the value you need is already configured as a `CredentialRef` (the user stored
it once through the Models/settings page or `.yaml`), then **you need no brokering
at all**: it is already an injected binding. Reference it from configuration
(`apiKeyEnv: DEEPSEEK_API_KEY`) or mount it for one command with
`credential_exec` through a reference-backed provider.

*Example today:* `hugging-face` (source `ref`) mounts the user's existing
`HF_TOKEN`. The broker never copies the value; it resolves the reference at each
execution and states plainly in the approval prompt that it **cannot narrow a
token it did not mint**.

Reach for this first. It is the cheapest, and it asks the user for nothing new.

### 2. A credential the provider can mint with a documented, non-interactive protocol → use **device flow** (`credential_request`)

OAuth 2.0 device authorization (RFC 8628) is the clean case and the reason this
plugin exists:

1. You call `credential_request({ provider: "github", purpose: "…" })`.
2. The user approves the **scope** in their own UI, out of band. Nothing is
   obtained before that.
3. The tool returns a one-time code and a URL. **Relay both into your reply** —
   chat is the only channel available when the user is remote.
4. A background job polls with the protocol's own interval while you keep working.
   You do not block, and you do not busy-poll.
5. The user enters the code. The token is stored through the brokering layer and
   bound to you. You are told through the job notice.

*Example today:* `github` (source `device`).

Before this existed, the working pattern was to run `gh auth refresh` as a
background job and relay `98AF-E16D` from its stdout. That worked, but it was a
property of `gh`, not of the harness. This is the same flow as a primitive.

### 3. A provider with no device flow and no stored reference → **browser probe, then ask the user to log in once**

Hugging Face's token UI has no device flow, and its tokens are minted by a web
form. Do **not** scrape a token out of the DOM: that pattern put a secret into an
agent's context as an ordinary tool result and depended on brittle DOM details.

`credential_status({ provider, checkBrowser: true })` answers the only question
that changes your plan — **is the browser profile logged in for this origin?** —
so you can branch before you burn a turn on a login redirect. It then tells you
when the user finished logging in. It reads no credential.

When the user is logged in, the sanctioned ways to actually obtain a credential
are (a) a device flow, if the provider has one, or (b) the user minting a token in
the provider's own UI and storing it once as a reference — case 1. The broker does
not automate account creation, CAPTCHA, email verification, or terms acceptance;
that is a boundary, not a gap.

### 4. Nothing above applies → **stop and tell the user**

Do not improvise: no scraping, no asking for a pasted secret, no writing a token
into a repository, no guessing at a credential's existence. Say what you need, in
what scope, for how long, and why — that request *is* the useful artifact, and
`credential_request` will say it in a form the user can approve or deny.

---

## Using a credential you hold

`credential_exec({ provider, command })` runs **one** command with the value
injected as the provider's conventional environment variable (`GH_TOKEN`,
`HF_TOKEN`) into that child process only. So ordinary tools work unchanged: `gh`,
`git`, `huggingface-cli`, and any code reading the variable.

- The value is **never added to your ambient environment**, so plain `pwsh`/`bash`
  calls do not carry it. There is no ambient secret to leak by accident.
- Any occurrence of the value in the command's output is **replaced** before you
  see it; if the broker cannot *prove* the value is gone, it withholds the output
  entirely and says so.
- `credential_status` lists what you hold; `credential_revoke` gives it back. Call
  it when the task that needed the credential is done.

## The security model, stated honestly

- **What is guaranteed.** The value is never a tool result: every model-facing
  projection is a whitelist (a field added to a stored grant later cannot leak by
  omission), and a brokered command's output is scrubbed fail-closed. Nothing is
  obtained without a human decision on the exact scope. Every refusal is
  fail-closed with its own message, and there is no weaker fallback path.
- **What is *not* guaranteed.** The credential store (`~/.dsh/.credentials.yaml`,
  0600 under 0700) **stops other OS users, not the model**: tool processes run as
  the same user and can read the file, and no sandbox mode singles it out — this
  is stated by the store's own README, and this plugin does not pretend otherwise.
  Reaching a value therefore takes a deliberate, transcript-visible act rather
  than being structurally impossible. An OS-keychain provider is the real fix and
  is deferred work in the store itself.
- **Redaction's limit.** It destroys whole-value occurrences and their common
  encodings (raw, trimmed, URL-encoded, base64) and catches a value hidden behind
  invisible characters. A command that reassembles the value from pieces evades
  it. Any process that legitimately *holds* a secret can exfiltrate it; what is
  guaranteed is that the broker's own results never contain it.
- **Revocation is local.** `credential_revoke` forgets the credential here. The
  provider is **not** told, so it may remain valid at the provider until it
  expires or you revoke it there. GitHub's device flow cannot revoke server-side
  at all: revocation needs the client secret that a public-client flow does not
  have. The tool says so rather than implying otherwise.
- **Authority does not travel.** A grant is bound to the **exact agent and
  session** that requested it. A subagent, a fork, or a resumed session inherits
  nothing and must ask for its own — which raises its own prompt to the user. A
  grant is never materialized into `process.env`.

## Lifetimes

| `lifetime` | Mountable by | Token kept |
|---|---|---|
| `this-session` (default) | that agent, that session, up to ~12 h | no |
| `this-task` | that agent, that session, up to ~2 h | no |
| `durable` | that agent, **still only that session** | yes — in the durable cache |

`durable` means one thing: **the token survives, so a later session reuses it
after its own approval instead of repeating the provider's browser step.** It is
never mounted on its own, and it is never a route to *wider* access — a cached
token is reused only when its scope already covers the new request, otherwise a
real device flow runs.

## Adding a provider

Adding a provider is an entry in `providers.js`, not a code path. A definition
declares:

- `source` — `device` (RFC 8628), `ref` (an existing `CredentialRef`), or
  `browser` (probe only);
- `permissions` — the **closed** vocabulary a caller may request, each with a
  description written for a non-expert, and `dangerous: true` where the approval
  prompt must warn;
- `defaultPermissions` — the narrowest sufficient set, and the schema default;
- `mount` — the environment variable and header form;
- `device` — client id (public by design), endpoints, and the grant type.

Then extend `test/broker.test.mjs`'s provider-shape test if the new source mode
needs it. Nothing in `broker.js` needs to change for an ordinary addition.

## The audit record

Two durable artifacts, joined by one id — and **the value cannot appear in either**,
because neither has a field for it.

**1. The approval pair**, appended by the approval service itself to the requesting
session's log: `approval/asked` carries the id, the tool name, the call id and the
full broker-generated `reason`; `approval/decided` carries the same id and the
outcome. Verified in a real session log:

```
approval/asked:   id=59718c70-… toolName=credential_request callId=call_00_… reason=963 chars
approval/decided: id=59718c70-… outcome=allowed-once
```

That `reason` is the human-readable scope block, recorded verbatim — provider, each
permission with its plain-language description, the resource limit, the lifetime,
which agent, and the caller's own words quoted and attributed. So "who asked for
what, when, approved by whom" is answerable from the log alone, without the broker
being consulted.

**2. The grant envelope** in the credential store (`credential-broker/<provider>-a<digest>`),
holding the scope, purpose, lifetime, `approvalId`, `grantedAt`, `expiresAt` and the
requesting agent and session ids. `ctx.credentials.listRecords()` enumerates these,
so a configuration surface can show what the user is authorized for, and
`revoke` removes exactly one.

A new session event type was deliberately **not** added: `KNOWN_SESSION_EVENT_TYPES`
is generated from in-repo `SessionEventMap` members and the persistence read path
refuses to interpret a log containing a type outside that set, so an out-of-tree
plugin's own event type would make sessions unreadable on resume. The audit above
needs no new vocabulary.

**The value is structurally absent.** Verified against a real session log after a
full grant-and-mount cycle: the raw token does not appear, its base64 does not
appear, the credential-store key does not appear, and the model-visible tool result
does not contain it.

## Optional: the authorization surface (`ctx.authorization`)

When a deployment mounts `@deepseek-ai/dsh-authorization`, the broker additionally
registers one **flow per device provider**, so the same device dance can be started
from a configuration surface with that surface rendering the notices. The flow
writes the durable token **cache** and never an agent-bound grant, because no agent
asked — the human did. A later agent request then finds the cache and, after its own
approval, reuses the token without a second browser step.

**This deployment does not mount that service** (verified live), so no
"Authorize with a one-time code" button exists here, and the broker's own device
flow does not need one. Mounting it is a one-row addition if you want the button:

```yaml
- insert:
    - id: authorization
      name: '@deepseek-ai/dsh-authorization'
```

Two things are worth knowing about this integration, both learned by running it
against the real seam:

- **Registration is reactive (`ctx.inject`), never a one-shot `ctx.get` at apply
  time.** An apply-time read races activation order: if the authorization row
  activates after this one, `ctx.get` returns `undefined`, no flow is registered,
  and nothing anywhere reports a problem — "no flows" and "no service" are
  indistinguishable from inside `apply`. Verified in-host with the service mounted:
  the apply-time form registered **0 of 37** live flows; the reactive form registers
  its flow every time.
- **A cancelled attempt commits nothing**, which is half of the seam's "the flow
  owns the write" contract and the half a cancel could violate. Verified in-host:
  `begin()` → the notice carried the code and URL → `cancel(key)` → the attempt
  settled `cancelled` → no record under the broker's scope, before or after.

The notice the flow emits is the same vocabulary the plugin otherwise relays in
chat — observed verbatim from a real GitHub response:

```
Open https://github.com/login/device and enter this code to authorize GitHub.
```

## Operating it

- **Activation needs a host restart.** The row is in `~/.dsh/cordis.patch.yml`, and
  the Web bundle disables the shared HMR row, so a new row takes effect on the next
  `dsh web` start. Compose without booting to check the row resolves:

  ```sh
  node <dsh>/lib/bin.js --profile web --dump-config | grep -A6 'id: credential-broker'
  ```

  Then in a session, `credential_status` should appear in the tool catalog.
- **Declare `tools` in `inject`.** Cordis *throws* on reading `ctx.tools` without
  declaring it — `cannot get property "tools" without inject` — and that throw
  happens during `apply`, so it takes the whole plugin tree down at boot rather
  than failing one call. This is not optional politeness, and it is why the tool
  registry is in `inject` alongside `credentials`. Reach an *optional* service with
  `ctx.get` instead. `test/plugin.test.mjs` reproduces this guard so the mistake
  cannot recur silently.
- **Optional extra.** Mounting `@deepseek-ai/dsh-authorization` as its own host row
  additionally exposes an "Authorize with a one-time code" button per device
  provider at a configuration surface; it writes the durable token *cache*. The
  device flow does **not** need it — the broker owns the mechanics — which is why
  the row is not mounted here. In this deployment `ctx.authorization` is verified
  ABSENT, so that button does not exist today.
- **`credential_exec` is advertised only when a shell executor is mounted.** This is
  the sandbox family's advertisement rule applied to the credential case: a tool
  whose capability is absent is withheld, because it could only ever refuse. The
  other three always register. Note what is deliberately *not* gated: runtime grant
  state. `dsh-tools` records that registration and disposal "may invalidate reuse
  from the first changed schema token", so a catalog that grew a tool on the first
  grant and lost it on expiry would churn the request prefix where the harness
  works hardest to keep it stable. The gate that protects the credential lives at
  execution time instead.
- **Approvals disabled.** Under `danger-full-access` the session policy is `never`.
  Every `credential_request` then fails closed with a distinct
  `[credential: approval prompts are disabled in this session …]` message and
  nothing is obtained or stored. This is verified live, not assumed.
- **Approvals disabled is the default in this deployment, and it makes brokering
  inert.** `$DSH_HOME/settings.yaml` pins `permission.defaultPreset: danger-full-access`,
  and that preset's approval stance is `never` (`dsh-base`'s `permission` row maps
  `danger-full-access` to `{sandbox: danger-full-access, approval: never}`). A
  session preset writes an `approval/policy` override, which OUTRANKS the approval
  row's own `config.policy` — so every new session, web or headless, refuses every
  `credential_request` with `[credential: approval prompts are disabled in this
  session …]` and nothing is obtained or stored. That is the fail-closed design
  working, not a fault, but it means the feature does nothing until the default
  changes:

  ```yaml
  # $DSH_HOME/settings.yaml
  permission:
    defaultPreset: workspace-write   # or read-only; anything but danger-full-access
  ```

  Per-session, the same choice is available from the permission preset control. A
  headless run can reach the affirmative path for testing by restating the preset
  in an overlay — see `tools/host-verify-approval.patch.yml`, which does exactly
  that without touching the settings document.
- **A tool result must be LOSSLESS JSON, and the registry enforces it.** A returned
  value the registry cannot round-trip fails the call with `returned invalid
  output: value is not lossless JSON`. The trap is that `undefined` is invisible to
  an ordinary field assertion and vanishes in the round trip, so a stray
  `someField: undefined` — or, worse, a spread that overrides a real value with one
  — passes every test that reads the fields it expects. This plugin shipped exactly
  that bug: `credential_status` failed outright the moment a grant existed, while a
  session with no grants worked fine. `test/broker.test.mjs` now round-trips every
  tool result through `JSON.parse(JSON.stringify(...))` and deep-equals it, which is
  the check that catches the whole class.
- **Keys.** Records live at `credential-broker/<provider>-a<digest>` (an
  agent-bound grant) and `credential-broker/<provider>-local` (the durable cache).
  Both segments must match the store's `^[a-z][a-z0-9-]*$`; the digest exists
  because an agent id is not required to.
- **Envelope rule.** The store admits a payload only if every nested value is
  lossless JSON **and** a plain object or array
  (`Object.getPrototypeOf(v) === Object.prototype`). Build envelopes from ordinary
  literals in this module's realm; a value built in another realm — a dynamic
  Cordis plugin's evaluator, for instance — is refused by name. An absent optional
  field must be `null`, never `undefined`, which is the one value `JSON.stringify`
  silently drops. `assertJsonSafe` enforces this at our own boundary and names the
  offending path.

## Tests

```sh
npm test
```

**`test/broker.test.mjs`** — the failure modes, which outnumber the happy path: a
denied request, a cancelled request, an unanswerable approval channel, a disabled
approval policy, an undefined permission, a resource on an account-wide provider,
an expired device code, `access_denied`, a provider that never answers, `slow_down`
widening the interval, an unrecognised protocol response, a refusal to start a
flow, a cross-provider scope escalation through the durable cache, a sibling agent,
a resumed session, a revocation racing an in-flight token, a base64-encoded secret,
a secret hidden behind an invisible character, and a reference that disappears
between grant and use.

**`test/plugin.test.mjs`** — the wiring: that `apply` registers exactly the four
tools, that the enums come from the provider definitions, that every optional
service is reached through `ctx.get`, that the renderers are total, that the
fiber-scoped teardown runs, and that an undeclared guarded-service read is
rejected the way Cordis rejects it.

**`test/device-flow.integration.test.mjs`** — the flow over real HTTP sockets
against a local RFC 8628 server: request encoding, the three poll outcomes, the
widened interval, the committed grant, and the scrub on the way out. A stubbed
`fetch` cannot show any of that.

### Verifying against the live world

These are not part of `npm test`: one needs the network, the others need a real host
process. Each is mounted by an explicit `--patch` overlay and reports to a file under
`%TEMP%`, because a headless run's `ctx.logger` output does not reach stdout. Every
record any of them writes is revoked before it returns.

```sh
D=<dsh>/lib/bin.js

# Does the real provider still issue a device code for our client id, and does it
# answer `authorization_pending` the way the poll expects? Nobody authorizes
# anything, so no token is issued and the pending code simply expires.
npm run verify:provider

# Apply, the real store write, a real command with the credential injected and
# scrubbed, and a real agent-OWNED polling job.
node $D --profile headless --patch tools/host-verify.patch.yml \
  "Call credential_broker_selfverify exactly once, then reply with OK"

# The approval path through the REAL approval service, and the audit record it
# writes (this overlay answers approvals with a machine, so it must never be
# mounted in a real session, and it restates the permission preset so the session
# policy is `ask` without touching $DSH_HOME/settings.yaml).
node $D --profile headless --patch tools/host-verify-approval.patch.yml \
  "Call credential_broker_selfverify_approval once, then reply with OK"

# The ctx.authorization integration, with that service actually mounted.
node $D --profile headless --patch tools/host-verify-authorization.patch.yml \
  "Call credential_broker_selfverify_authorization once, then reply with OK"
```

The first host verification simulates exactly two things — the human's approval and
the provider's HTTP — because those are the two a host cannot supply by itself. It
proves the rest: `apply` runs, a real agent owns the polling job, the grant lands
in the real store and is enumerable there, a real `pwsh` child receives `GH_TOKEN`
(this is what proves `dsh-subprocess` merges an explicit plugin `env` AFTER its
credential scrub), the value is destroyed before it can reach the model, and
revocation leaves no residue.

**Read a session log directly** to see the audit record (the file is zstd with one
frame per append, so Node's decompressor stops at the first frame — walk every
frame start):

```js
// $DSH_HOME/sessions/<workspace-slug>/<session-id>/session.jsonl.zstd
const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
let text = ''
for (let i = 0; (i = buf.indexOf(magic, i)) !== -1; i += 4) {
  try {
    const part = zlib.zstdDecompressSync(buf.subarray(i)).toString('utf8')
    if (part.startsWith('{')) text += part
  } catch {}
}
```
