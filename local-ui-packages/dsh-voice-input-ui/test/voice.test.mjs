// Voice input — tests for the pure logic in the shipped browser bundle.
//
// The bundle is a single file that registers itself with the shell's module
// loader on import, so it cannot be imported directly in Node. Rather than
// re-implementing its helpers (which would test a copy, not the code that ships),
// this stubs the loader and the two globals the bundle touches at top level and
// then exercises the exported helpers from the REAL bundle.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

/** Minimal React stand-in: the helpers under test never render. */
const fakeReact = {
  createElement() {
    return { type: 'stub' }
  },
  useState() {
    return [undefined, () => {}]
  },
  useRef() {
    return { current: undefined }
  },
  useEffect() {},
  useMemo(fn) {
    return fn()
  },
  useCallback(fn) {
    return fn
  },
  useSyncExternalStore() {
    return undefined
  },
}

let bundled = null

globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      bundled = entry.factory((specifier) => (specifier === 'react' ? fakeReact : {}))
    },
  },
}
globalThis.document = {
  // Returning a non-null element makes the bundle skip its style injection.
  querySelector: () => ({}),
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild() {} },
  documentElement: { lang: 'en-GB' },
}

await import(pathToFileURL(resolve('lib/client.js')).href)

test('the bundle registers itself and exports its helpers', () => {
  assert.notEqual(bundled, null, 'the loader received a module')
  assert.equal(typeof bundled.apply, 'function')
  assert.deepEqual(bundled.inject, ['slots'])
  assert.equal(typeof bundled.appendSegment, 'function')
  assert.equal(typeof bundled.messageFor, 'function')
})

test('appendSegment: joins with exactly one space', () => {
  const { appendSegment } = bundled
  assert.equal(appendSegment('', 'hello'), 'hello')
  assert.equal(appendSegment('hello', 'world'), 'hello world')
  assert.equal(appendSegment('hello ', 'world'), 'hello world', 'no double space at a hand-off')
  assert.equal(appendSegment('hello\n', 'world'), 'hello\nworld')
  assert.equal(appendSegment('', '  padded  '), 'padded', 'the segment itself is trimmed')
})

test('appendSegment: a blank segment never mutates the draft', () => {
  const { appendSegment } = bundled
  assert.equal(appendSegment('keep me', ''), 'keep me')
  assert.equal(appendSegment('keep me', '   '), 'keep me')
  assert.equal(appendSegment('keep me', undefined), 'keep me')
  assert.equal(appendSegment(undefined, 'fresh'), 'fresh')
})

test('appendSegment: successive dictation runs accumulate in order', () => {
  const { appendSegment } = bundled
  const draft = ['add a', 'test for', 'the parser'].reduce((acc, piece) => appendSegment(acc, piece), '')
  assert.equal(draft, 'add a test for the parser')
})

test('messageFor: every failure names its cause and a next step', () => {
  const { messageFor } = bundled
  assert.match(messageFor('not-allowed'), /permission/i)
  assert.match(messageFor('service-not-allowed'), /permission/i)
  assert.match(messageFor('audio-capture'), /microphone/i)
  assert.match(messageFor('network'), /network/i)
  assert.match(messageFor('no-speech'), /did not hear/i)
  assert.match(messageFor('language-not-supported'), /not supported/i)
  assert.match(messageFor('aborted'), /stopped/i)
  // An unknown code still reports itself rather than vanishing.
  assert.match(messageFor('weird-state'), /weird-state/)
  assert.match(messageFor(''), /failed/i)
})
