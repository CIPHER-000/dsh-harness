// Secret redaction for the one place a credential value can meet model-visible
// text: the captured output of a brokered command.
//
// ── Why redaction exists here at all ────────────────────────────────────────
// The honest reason: `credential_exec` injects a live secret into a child
// process, and that child can print it. The broker holds the value, so it can
// recognise it on the way out and destroy it before the text becomes a tool
// result. That is the difference between "the value must not reach the model"
// (an aspiration) and "the value cannot reach the model through this path"
// (a property this module enforces).
//
// ── What it does NOT cover, stated plainly ──────────────────────────────────
// Redaction matches whole-value occurrences and their common encodings. A command
// that prints the value in pieces (`echo ${TOKEN:0:4}${TOKEN:4}`), character by
// character, or after an arbitrary transformation the broker cannot predict will
// evade it. There is no general solution to that: any process that legitimately
// HOLDS a secret can exfiltrate it. What the design guarantees is narrower and
// still worth having: the value is never in the broker's own results, and a
// plain `echo` of it is caught. Reaching a partial leak requires a deliberate,
// transcript-visible act.
//
// ── Fail-closed ─────────────────────────────────────────────────────────────
// `scrub` never returns text it is unsure about. If the whole value still appears
// after substitution (a case the pattern set missed), it reports `safe: false`
// and the caller withholds the output entirely rather than emitting it.

/** The placeholder that replaces a secret. Names the provider, never the value. */
function markerFor(label) {
  return `[credential-broker:REDACTED ${label}]`
}

/**
 * Every spelling of one secret the redactor knows how to destroy. Derived once
 * per grant so the hot path is a fixed list of exact strings.
 * @param {string} secret - the live value.
 * @returns {string[]} distinct spellings, longest first so substitution never
 *   leaves a fragment behind.
 */
export function secretSpellings(secret) {
  const forms = new Set()
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0) forms.add(value)
  }
  add(secret)
  add(secret.trim())
  // URL/query encodings: a token placed in a query string or a form body.
  try {
    add(encodeURIComponent(secret))
    add(encodeURIComponent(secret.trim()))
  } catch {
    // A lone surrogate makes encodeURIComponent throw; the raw form still covers it.
  }
  // Base64, which `echo -n "$TOKEN" | base64` produces verbatim.
  try {
    if (typeof Buffer !== 'undefined') {
      add(Buffer.from(secret, 'utf8').toString('base64'))
      add(Buffer.from(secret.trim(), 'utf8').toString('base64'))
    }
  } catch {
    // No Buffer in this runtime: base64 coverage is simply absent, not faked.
  }
  // Longest first: replacing a prefix before the whole value would leave a tail.
  return [...forms].sort((left, right) => right.length - left.length)
}

/**
 * Strip characters that can hide a value from an exact-string search without
 * changing how a human or a parser reads it: zero-width and other invisible
 * format characters, plus all whitespace. A token split as `ghp_AB\u200Bc123`
 * reads as the whole token downstream while defeating a literal `includes()`, so
 * the leak check compares normalized forms as well.
 * @param {string} text - text to normalize.
 * @returns {string} the text with invisible characters and whitespace removed.
 */
export function normalizeForLeakCheck(text) {
  return text.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\s]/g, '')
}

/**
 * Build a redactor for one secret.
 * @param {string} secret - the live value to destroy on sight.
 * @param {string} label - provider id used in the replacement marker.
 * @returns {{scrub: (text: string) => {text: string, safe: boolean, hits: number}, spellings: string[]}}
 *   `scrub` replaces every known spelling and reports whether the result is
 *   trustworthy; `safe: false` means the caller must withhold the text.
 */
export function createRedactor(secret, label) {
  const spellings = secretSpellings(secret)
  const marker = markerFor(label)
  // The two forms whose absence proves the scrub worked. Encoded spellings are a
  // best-effort extra, not a guarantee, so they are not part of the proof.
  const mustVanish = [...new Set([secret, secret.trim()])].filter((value) => value.length > 0)
  // The normalized forms catch a value hidden behind invisible characters.
  const mustVanishNormalized = mustVanish.map(normalizeForLeakCheck).filter((value) => value.length > 0)

  return {
    spellings,
    scrub(text) {
      if (typeof text !== 'string' || text.length === 0) return { text: '', safe: true, hits: 0 }
      let out = text
      let hits = 0
      for (const spelling of spellings) {
        if (!out.includes(spelling)) continue
        hits += out.split(spelling).length - 1
        out = out.split(spelling).join(marker)
      }
      const normalized = normalizeForLeakCheck(out)
      const safe =
        mustVanish.every((value) => !out.includes(value)) &&
        mustVanishNormalized.every((value) => !normalized.includes(value))
      return { text: out, safe, hits }
    },
  }
}

/**
 * Whether any of these values appears in one string. Used by tests and by the
 * broker's own assertion that a model-facing projection carries no secret.
 * @param {string} text - text to search.
 * @param {readonly string[]} values - candidate secrets.
 * @returns {boolean} true when a value occurs in the text.
 */
export function containsAny(text, values) {
  if (typeof text !== 'string') return false
  return values.some((value) => typeof value === 'string' && value.length > 0 && text.includes(value))
}
