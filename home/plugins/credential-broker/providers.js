// Provider definitions for dsh-credential-broker.
//
// ── Why this file is data ───────────────────────────────────────────────────
// Adding a provider must be an entry here, not a code path in broker.js. A
// provider declares WHERE a credential comes from (`source`), WHAT access can be
// requested (`permissions`, a closed vocabulary the model cannot widen), HOW the
// obtained value is mounted for a command (`mount`), and — where the protocol
// needs them — its endpoints. Nothing in this file is a secret: `clientId` for a
// device flow is a public OAuth application identifier, which is exactly what
// RFC 8628 is designed around.
//
// ── The three source modes ──────────────────────────────────────────────────
//   'device'  The provider implements OAuth 2.0 device authorization (RFC 8628).
//             The broker obtains a NEW token of exactly the approved scope. This
//             is the preferred mode: least privilege is real, because the
//             provider mints a credential carrying only the requested scopes.
//   'ref'     The credential already exists behind a `CredentialRef` in the
//             harness credential store (the user put it there once). A grant is
//             then a HANDLE to that reference, never a copy. The broker cannot
//             narrow an existing token, and it says so in the approval prompt
//             rather than pretending otherwise.
//   'browser' No token can be obtained without the user's own browser and there
//             is no device flow. The broker only answers "is this origin
//             authenticated right now?" and tells the agent when the user has
//             finished logging in. It never reads a credential out of the DOM —
//             that is the pattern this plugin exists to replace.
//
// ── Scope legibility ────────────────────────────────────────────────────────
// Every permission carries a `description` written for a NON-EXPERT, because
// those descriptions are what the human reads in the approval prompt. A
// permission marked `dangerous: true` is called out explicitly there.

/**
 * A permission a caller may request. `native` is the provider's own scope
 * spelling; for GitHub it is identical, but the indirection is what lets a
 * future provider translate its vocabulary without touching the broker.
 * @typedef {object} ProviderPermission
 * @property {string} description Non-expert-facing sentence, shown in the approval prompt.
 * @property {string[]} native Provider-native scope tokens this permission maps to.
 * @property {boolean} [dangerous] Whether the approval prompt must warn about it.
 */

/**
 * One provider definition.
 * @typedef {object} ProviderDefinition
 * @property {string} id Lowercase-hyphenated id; also the credential record's id segment.
 * @property {string} label Human-facing name.
 * @property {string} origin Origin whose authentication state matters (browser mode).
 * @property {'device'|'ref'|'browser'} source Credential source mode.
 * @property {string} [summary] One line describing what a grant is for, shown in the prompt.
 * @property {Record<string, ProviderPermission>[]} [permissions] Closed requestable vocabulary.
 * @property {string} [defaultPermissions] Narrowest sufficient set; the schema default.
 * @property {boolean} [resourceScoped] Whether a request must name a resource.
 * @property {object} [device] Device-flow configuration (RFC 8628).
 * @property {object} [mount] How a value becomes usable by one command.
 * @property {object} [browserProbe] Login-state probe for browser mode.
 * @property {object} [ref] Reference-backed source configuration.
 */

/** GitHub permission vocabulary. Descriptions are the text a user reads. */
const GITHUB_PERMISSIONS = {
  public_repo: {
    description: 'Read and write PUBLIC repositories you can already reach.',
    native: ['public_repo'],
  },
  repo: {
    description: 'Read and write ALL repositories you can already reach, private ones included.',
    native: ['repo'],
    dangerous: true,
  },
  workflow: {
    description: 'Add or update GitHub Actions workflow files (.github/workflows).',
    native: ['workflow'],
  },
  'read:org': {
    description: 'Read your organisation membership and team lists.',
    native: ['read:org'],
  },
  gist: {
    description: 'Create and manage your gists.',
    native: ['gist'],
  },
  'read:user': {
    description: 'Read your basic profile data.',
    native: ['read:user'],
  },
  delete_repo: {
    description: 'DELETE repositories you administer. Irreversible.',
    native: ['delete_repo'],
    dangerous: true,
  },
}

/** @type {ProviderDefinition[]} */
export const PROVIDERS = [
  {
    id: 'github',
    label: 'GitHub',
    origin: 'https://github.com',
    source: 'device',
    summary: 'Push commits, open pull requests, and write workflow files as you.',
    permissions: GITHUB_PERMISSIONS,
    // Deliberately the narrowest useful set. `repo` (all repositories) is never a
    // default: a caller that wants it must ask for it by name, and the prompt
    // warns the human when it does.
    defaultPermissions: ['public_repo', 'workflow', 'read:org'],
    resourceScoped: false,
    device: {
      // The `gh` CLI's public OAuth application identifier. It is not a secret:
      // device flow carries no client secret by design, and this is the value
      // that makes the flow work without the user registering their own app.
      clientId: '178c6fc778ccc68e1d6a',
      scopeSeparator: ' ',
      endpoints: {
        deviceAuthorization: 'https://github.com/login/device/code',
        token: 'https://github.com/login/oauth/access_token',
        // GitHub's token revocation needs basic auth with the client SECRET, which
        // a public-client device flow does not have. Revocation is therefore
        // local-only for GitHub, stated plainly in `revoke` output.
        revoke: null,
      },
      // GitHub answers with `Accept: application/json`; without it the token
      // endpoint replies form-encoded and the poll cannot read the error code.
      headers: { Accept: 'application/json' },
      grantType: 'urn:ietf:params:oauth:grant-type:device_code',
      verificationUri: 'https://github.com/login/device',
    },
    mount: { envVar: 'GH_TOKEN', header: 'Authorization', prefix: 'Bearer ' },
  },

  {
    id: 'hugging-face',
    label: 'Hugging Face',
    origin: 'https://huggingface.co',
    source: 'ref',
    summary: 'Read and write model repositories as you.',
    // Hugging Face has no device flow. Its tokens are minted in its own web UI,
    // scoped to individual repositories. The broker therefore does NOT mint one:
    // it mounts an existing HF_TOKEN reference, so the human creates the token in
    // the HF UI (three repo-scoped checkboxes — the good pattern) and stores it
    // once through the harness credential store. The broker reports honestly that
    // it cannot narrow a token it did not mint.
    permissions: {
      'token.read': {
        description: 'Use the token exactly as you scoped it in Hugging Face.',
        native: [],
      },
    },
    defaultPermissions: ['token.read'],
    resourceScoped: false,
    ref: { refs: ['HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN'] },
    browserProbe: {
      // Used only to ANSWER "is the profile logged in?" — never to read a token.
      url: 'https://huggingface.co/settings/tokens',
      loginIndicators: ['/login'],
    },
    mount: { envVar: 'HF_TOKEN', header: 'Authorization', prefix: 'Bearer ' },
  },
]

/**
 * Index the provider definitions by id.
 * @param {readonly ProviderDefinition[]} providers - definitions to index.
 * @returns {Map<string, ProviderDefinition>} id → definition.
 */
export function indexProviders(providers = PROVIDERS) {
  const index = new Map()
  for (const provider of providers) {
    if (index.has(provider.id)) throw new Error(`duplicate provider id "${provider.id}"`)
    index.set(provider.id, provider)
  }
  return index
}

/**
 * The union of every provider's permission names, for the tool schema's enum.
 * A per-provider enum is not expressible in one schema, so the catalog advertises
 * the union and the broker enforces the per-provider vocabulary at execution —
 * which is where the real gate has to be anyway.
 * @param {readonly ProviderDefinition[]} providers - definitions to scan.
 * @returns {string[]} every requestable permission name, sorted.
 */
export function allPermissionNames(providers = PROVIDERS) {
  const names = new Set()
  for (const provider of providers) {
    for (const name of Object.keys(provider.permissions ?? {})) names.add(name)
  }
  return [...names].sort()
}
