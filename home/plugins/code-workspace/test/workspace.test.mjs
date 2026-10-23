// Code workspace — automated tests.
//
// These cover the parts that can be wrong in ways a browser cannot show:
// path jail, secret refusal, the version-guarded save, baseline capture, the
// diff engine, and the activity fold. The `Workspace` tests drive a fake `ctx.fs`
// so the conflict path is exercised without touching a real tree.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  Workspace,
  WorkspaceError,
  isSkippedDirectory,
  languageOf,
  looksBinary,
  normaliseRelative,
  secretReason,
  watchWorkspace,
} from '../files.js'
import { BaselineVault, buildDiffReport, diffText, toHunks } from '../diff.js'
import { ActivityFeed, classifyCommand, extractExitCode, activityVerbOf, targetPathOf } from '../activity.js'

/** Normalise a path to forward slashes for the fake backend's keys. */
const norm = (value) => String(value).replaceAll('\\', '/')

/**
 * A minimal `ctx.fs` stand-in: a Map of absolute path -> { content, version }.
 * Versions increment on every write so the stale-save path is reachable.
 */
function fakeFs(initial) {
  const files = new Map()
  const directories = new Set()
  let counter = 0
  for (const [path, content] of Object.entries(initial ?? {})) {
    counter += 1
    files.set(norm(path), { content, version: `v${counter}` })
    const parts = norm(path).split('/')
    for (let index = 1; index < parts.length; index += 1) {
      directories.add(parts.slice(0, index).join('/'))
    }
  }
  return {
    files,
    async resolve(path) {
      return { displayPath: norm(path), targetKey: norm(path) }
    },
    async stat(target) {
      const entry = files.get(norm(target.displayPath))
      if (entry === undefined) {
        if (directories.has(norm(target.displayPath))) {
          return { version: 'dir', type: 'directory', size: 0 }
        }
        return undefined
      }
      return { version: entry.version, type: 'file', size: Buffer.byteLength(entry.content) }
    },
    async readText(target) {
      const entry = files.get(norm(target.displayPath))
      if (entry === undefined) throw new Error('FS_NOT_FOUND')
      return entry.content
    },
    async writeText(target, content) {
      counter += 1
      const version = `v${counter}`
      files.set(norm(target.displayPath), { content, version })
      return { version }
    },
    async listDir(target) {
      const prefix = `${norm(target.displayPath).replace(/\/+$/, '')}/`
      const seen = new Map()
      for (const [path, entry] of files) {
        if (!path.startsWith(prefix)) continue
        const rest = path.slice(prefix.length)
        const slash = rest.indexOf('/')
        const name = slash === -1 ? rest : rest.slice(0, slash)
        if (name === '') continue
        seen.set(name, {
          name,
          type: slash === -1 ? 'file' : 'directory',
          size: slash === -1 ? Buffer.byteLength(entry.content) : undefined,
        })
      }
      return [...seen.values()]
    },
  }
}

/** A Workspace over a fake backend rooted at /ws. */
function makeWorkspace(initial, limits) {
  const fs = fakeFs(initial)
  const workspace = new Workspace({ root: '/ws', fs, limits })
  return { workspace, fs }
}

// ── path jail ──────────────────────────────────────────────────────────────

test('path jail: upward traversal is refused outright', () => {
  assert.equal(normaliseRelative('a/b.txt'), 'a/b.txt')
  assert.equal(normaliseRelative('./a//b/../b.txt'), 'a/b.txt')
  assert.equal(normaliseRelative('a\\b\\c.txt'), 'a/b/c.txt')
  assert.throws(() => normaliseRelative('../secrets.txt'), /leaves the workspace root/)
  assert.throws(() => normaliseRelative('a/../../x'), /leaves the workspace root/)
  assert.throws(() => normaliseRelative('..'), /leaves the workspace root/)
})

test('path jail: an absolute-looking path cannot escape the root', () => {
  const { workspace } = makeWorkspace({})
  // A leading slash is stripped, so it resolves INSIDE the workspace.
  assert.equal(workspace.resolveSafe('/etc/passwd'), 'etc/passwd')
  assert.equal(workspace.absoluteOf('a/b'), '/ws/a/b')
  assert.throws(() => workspace.resolveSafe('../../etc/passwd'), /outside the workspace|leaves the workspace/)
})

test('path jail: a sibling directory that shares the prefix is not inside', () => {
  // /ws-evil must not be treated as inside /ws.
  const fs = fakeFs({})
  const workspace = new Workspace({ root: '/ws', fs })
  const escape = () => {
    const absolute = '/ws-evil/secret.txt'
    if (!absolute.startsWith(workspace.rootPrefix)) {
      throw new WorkspaceError('path-escape', 'outside the workspace')
    }
  }
  assert.throws(escape, /outside the workspace/)
})

// ── secrets ────────────────────────────────────────────────────────────────

test('secrets: credential-shaped files are refused by name and extension', () => {
  assert.match(secretReason('.env'), /environment secrets/)
  assert.match(secretReason('config/.env.local'), /environment secrets/)
  assert.match(secretReason('keys/id_rsa'), /credential file name/)
  assert.match(secretReason('certs/server.pem'), /private keys/)
  assert.match(secretReason('store/keystore.p12'), /private keys/)
  assert.match(secretReason('secrets/api.yaml'), /names secrets/)
  assert.equal(secretReason('src/index.js'), null)
  assert.equal(secretReason('README.md'), null)
})

test('secrets: reading a refused file fails with a 403-grade code', async () => {
  const { workspace } = makeWorkspace({ '/ws/.env': 'API_KEY=super-secret' })
  await assert.rejects(() => workspace.read('.env'), (error) => {
    assert.equal(error.code, 'secret-file')
    assert.ok(!JSON.stringify(error.message).includes('super-secret'), 'the secret must not appear in the error')
    return true
  })
})

// ── read / list ────────────────────────────────────────────────────────────

test('read: returns content, version and a language hint', async () => {
  const { workspace } = makeWorkspace({ '/ws/src/app.mjs': 'export const x = 1\n' })
  const file = await workspace.read('src/app.mjs')
  assert.equal(file.content, 'export const x = 1\n')
  assert.equal(file.language, 'javascript')
  assert.match(file.version, /^v\d+$/)
  assert.equal(file.binary, false)
  assert.equal(file.tooLarge, false)
})

test('read: a missing file and a directory each fail with a distinct code', async () => {
  const { workspace } = makeWorkspace({ '/ws/src/app.mjs': 'x' })
  await assert.rejects(() => workspace.read('nope.txt'), (error) => error.code === 'not-found')
  await assert.rejects(() => workspace.read('src'), (error) => error.code === 'not-a-file')
})

test('read: binary content is flagged rather than shipped to the browser', () => {
  assert.equal(looksBinary('a\u0000b'), true)
  assert.equal(looksBinary('plain text'), false)
  assert.equal(languageOf('a/b.ts'), 'typescript')
  assert.equal(languageOf('a/b.unknown'), 'text')
})

test('list: directories sort first and skipped noise is hidden', async () => {
  const { workspace } = makeWorkspace({
    '/ws/src/a.js': 'a',
    '/ws/src/node_modules/pkg/index.js': 'x',
    '/ws/README.md': '# hi',
  })
  const listing = await workspace.list('')
  const names = listing.entries.map((entry) => `${entry.type}:${entry.name}`)
  assert.deepEqual(names, ['directory:src', 'file:README.md'])
  const inside = await workspace.list('src')
  assert.deepEqual(inside.entries.map((entry) => entry.name), ['a.js'])
  assert.equal(isSkippedDirectory('node_modules'), true)
})

test('list: an oversized file is reported without its content', async () => {
  const { workspace } = makeWorkspace({ '/ws/big.txt': 'x'.repeat(500) }, { maxFileBytes: 100 })
  const file = await workspace.read('big.txt')
  assert.equal(file.tooLarge, true)
  assert.equal(file.content, '')
  assert.equal(file.size, 500)
})

// ── the version-guarded save ───────────────────────────────────────────────

test('save: a matching version writes and returns the new version', async () => {
  const { workspace } = makeWorkspace({ '/ws/a.txt': 'one' })
  const before = await workspace.read('a.txt')
  const outcome = await workspace.write('a.txt', 'two', before.version)
  assert.equal(outcome.created, false)
  assert.notEqual(outcome.version, before.version)
  assert.equal((await workspace.read('a.txt')).content, 'two')
})

test('save: a stale version is refused and nothing is written', async () => {
  const { workspace } = makeWorkspace({ '/ws/a.txt': 'one' })
  const opened = await workspace.read('a.txt')
  // The agent edits underneath us.
  await workspace.write('a.txt', 'agent changed this', opened.version)
  await assert.rejects(() => workspace.write('a.txt', 'my edit', opened.version), (error) => {
    assert.equal(error.code, 'stale')
    return true
  })
  assert.equal((await workspace.read('a.txt')).content, 'agent changed this', 'the concurrent edit survived')
})

test('save: writing an existing file without a version is a conflict, not a silent overwrite', async () => {
  const { workspace } = makeWorkspace({ '/ws/a.txt': 'one' })
  await assert.rejects(() => workspace.write('a.txt', 'blind', undefined), (error) => {
    assert.equal(error.code, 'stale')
    return true
  })
  assert.equal((await workspace.read('a.txt')).content, 'one')
})

test('save: writing a file that was deleted after opening is refused', async () => {
  const { workspace, fs } = makeWorkspace({ '/ws/a.txt': 'one' })
  const opened = await workspace.read('a.txt')
  fs.files.delete('/ws/a.txt')
  await assert.rejects(() => workspace.write('a.txt', 'resurrect', opened.version), (error) => {
    assert.equal(error.code, 'not-found')
    return true
  })
})

test('save: a secret path and an oversized body are both refused', async () => {
  const { workspace } = makeWorkspace({ '/ws/a.txt': 'x' }, { maxFileBytes: 10 })
  await assert.rejects(() => workspace.write('.env', 'X=1', null), (error) => error.code === 'secret-file')
  await assert.rejects(() => workspace.write('a.txt', 'y'.repeat(50), 'v1'), (error) => error.code === 'too-large')
})

test('save: the sandbox policy is resolved WITH the session, so its cwd is the write boundary', async () => {
  // Regression: resolving the policy with `{}` uses the agentless fallback root,
  // so every dashboard save was denied as "outside the workspace" even though the
  // path was plainly inside it. The session must travel to the policy.
  const requests = []
  const session = { header: { cwd: '/ws' } }
  const fs = fakeFs({ '/ws/a.txt': 'one' })
  const workspace = new Workspace({
    root: '/ws',
    fs,
    session,
    sandboxPolicy: {
      resolve(request) {
        requests.push(request)
        return { mode: 'danger-full-access', workspaceRoot: '/ws' }
      },
    },
  })
  const opened = await workspace.read('a.txt')
  await workspace.write('a.txt', 'two', opened.version)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].session, session, 'the session is what makes the cwd the boundary')
})

test('save: without a live session the policy still resolves', async () => {
  const requests = []
  const { workspace } = makeWorkspace({ '/ws/a.txt': 'one' })
  workspace.sandboxPolicy = {
    resolve(request) {
      requests.push(request)
      return undefined
    },
  }
  const opened = await workspace.read('a.txt')
  await workspace.write('a.txt', 'two', opened.version)
  assert.deepEqual(requests, [{}], 'an agentless call resolves with no session rather than failing')
})

test('save: a denied write surfaces as a write failure, not a silent success', async () => {
  const fs = fakeFs({ '/ws/a.txt': 'one' })
  fs.writeText = async () => {
    throw new Error('file access denied under workspace-write mode')
  }
  const workspace = new Workspace({ root: '/ws', fs })
  const opened = await workspace.read('a.txt')
  await assert.rejects(() => workspace.write('a.txt', 'two', opened.version), (error) => {
    assert.equal(error.code, 'write-failed')
    assert.match(error.message, /denied/)
    return true
  })
})

// ── search ─────────────────────────────────────────────────────────────────

test('search: filename mode and text mode are separate and bounded', async () => {
  const { workspace } = makeWorkspace({
    '/ws/src/alpha.js': 'const needle = 1\nconst other = 2\n',
    '/ws/src/beta.js': 'nothing here\n',
    '/ws/needle.md': '# needle\n',
  })
  const byName = await workspace.search('needle', { mode: 'files' })
  assert.deepEqual(byName.files.map((hit) => hit.path).sort(), ['needle.md'])

  const byText = await workspace.search('needle', { mode: 'text' })
  const hits = byText.text.map((hit) => `${hit.path}:${hit.line}`)
  assert.ok(hits.includes('src/alpha.js:1'), `expected a text hit, got ${hits.join(', ')}`)
  assert.equal(byText.text.every((hit) => hit.preview.includes('needle')), true)
})

test('search: an empty query is rejected', async () => {
  const { workspace } = makeWorkspace({ '/ws/a.js': 'x' })
  await assert.rejects(() => workspace.search(''), (error) => error.code === 'invalid-query')
})

// ── diff ───────────────────────────────────────────────────────────────────

test('diff: additions, deletions and context are exact', () => {
  const before = 'a\nb\nc\nd\ne\n'
  const after = 'a\nb\nCHANGED\nd\ne\n'
  const { rows, stats } = diffText(before, after)
  assert.equal(stats.added, 1)
  assert.equal(stats.removed, 1)
  const changed = rows.filter((row) => row.kind !== 'context')
  assert.deepEqual(changed.map((row) => `${row.kind}:${row.text}`), ['del:c', 'add:CHANGED'])
  assert.equal(rows.find((row) => row.text === 'c').oldLine, 3)
  assert.equal(rows.find((row) => row.text === 'CHANGED').newLine, 3)
})

test('diff: a pure insertion and a pure deletion are both reported', () => {
  const inserted = diffText('a\nb\n', 'a\nX\nb\n')
  assert.equal(inserted.stats.added, 1)
  assert.equal(inserted.stats.removed, 0)
  const deleted = diffText('a\nX\nb\n', 'a\nb\n')
  assert.equal(deleted.stats.added, 0)
  assert.equal(deleted.stats.removed, 1)
})

test('diff: hunks carry surrounding context and correct line numbers', () => {
  const before = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n')
  const after = before.replace('line 10', 'line 10 CHANGED')
  const report = buildDiffReport({ path: 'a.txt', baseline: before, current: after })
  assert.equal(report.available, true)
  assert.equal(report.stats.hunks, 1)
  const hunk = report.hunks[0]
  assert.equal(hunk.oldStart, 7, 'three context lines before line 10')
  assert.equal(hunk.newStart, 7)
  assert.ok(hunk.rows.some((row) => row.kind === 'context' && row.text === 'line 9'))
  assert.ok(hunk.rows.some((row) => row.kind === 'add' && row.text.includes('CHANGED')))
})

test('diff: an identical file reports identical, a missing baseline reports unavailable', () => {
  const same = buildDiffReport({ path: 'a.txt', baseline: 'x', current: 'x' })
  assert.equal(same.identical, true)
  assert.deepEqual(same.hunks, [])
  const unknown = buildDiffReport({ path: 'a.txt', baseline: undefined, current: 'x' })
  assert.equal(unknown.available, false, 'a missing baseline must not read as "unchanged"')
  assert.match(unknown.reason, /no baseline/)
})

test('diff: a very large change degrades to coarse instead of allocating', () => {
  const before = Array.from({ length: 2500 }, (_, index) => `old ${index}`).join('\n')
  const after = Array.from({ length: 2500 }, (_, index) => `new ${index}`).join('\n')
  const result = diffText(before, after)
  assert.equal(result.coarse, true)
  assert.equal(result.stats.added, 2500)
  assert.equal(result.stats.removed, 2500)
})

test('diff: toHunks merges nearby changes into one hunk', () => {
  const before = 'a\nb\nc\nd\ne\nf\ng\n'
  const after = 'a\nB\nc\nd\ne\nF\ng\n'
  const { rows } = diffText(before, after)
  const hunks = toHunks(rows)
  assert.equal(hunks.length, 1, 'changes two lines apart share a hunk')
})

// ── baseline vault ─────────────────────────────────────────────────────────

test('vault: first sight wins, so the original survives later reads', () => {
  const vault = new BaselineVault({ maxFiles: 10, maxBytes: 1_000_000 })
  assert.equal(vault.seed('a.txt', 'original'), true)
  assert.equal(vault.seed('a.txt', 'later'), false)
  assert.equal(vault.get('a.txt'), 'original')
  vault.rebase('a.txt', 'deliberate')
  assert.equal(vault.get('a.txt'), 'deliberate')
})

test('vault: it evicts oldest first instead of growing without bound', () => {
  const vault = new BaselineVault({ maxFiles: 3, maxBytes: 1_000_000 })
  vault.seed('a', '1')
  vault.seed('b', '2')
  vault.seed('c', '3')
  vault.seed('d', '4')
  assert.equal(vault.entries.size <= 3, true)
  assert.equal(vault.has('a'), false, 'the oldest entry was evicted')
  assert.equal(vault.has('d'), true)
})

// ── activity ───────────────────────────────────────────────────────────────

test('activity: a shell call is correlated from start to finish', () => {
  const feed = new ActivityFeed()
  feed.begin('s1', { callId: 'c1', name: 'pwsh', args: { command: 'node --test x.mjs' } })
  let snapshot = feed.snapshot('s1')
  assert.equal(snapshot.idle, false)
  assert.equal(snapshot.current.verb, 'running tests')
  assert.equal(snapshot.current.kind, 'test')

  feed.end('s1', { callId: 'c1', name: 'pwsh', isError: false, content: 'pass 4\nfail 0' })
  snapshot = feed.snapshot('s1')
  assert.equal(snapshot.idle, true)
  assert.equal(snapshot.commands.length, 1)
  assert.equal(snapshot.commands[0].kind, 'test')
  assert.equal(snapshot.commands[0].status, 'passed')
  assert.match(snapshot.commands[0].output, /pass 4/)
  assert.equal(snapshot.commands[0].durationMs >= 0, true)
})

test('activity: a failing command is marked failed, and huge output is bounded', () => {
  const feed = new ActivityFeed()
  feed.begin('s1', { callId: 'c1', name: 'pwsh', args: { command: 'npm test' } })
  feed.end('s1', { callId: 'c1', name: 'pwsh', isError: true, content: 'x'.repeat(50_000) })
  const row = feed.snapshot('s1').commands[0]
  assert.equal(row.status, 'failed')
  assert.equal(row.truncated, true)
  assert.ok(row.output.length < 25_000, 'the SSE payload must stay bounded')
})

test('activity: file touches are tracked with write/read and de-duplicated', () => {
  const feed = new ActivityFeed()
  feed.begin('s1', { callId: 'c1', name: 'read', args: { file_path: 'src/a.js' } })
  feed.begin('s1', { callId: 'c2', name: 'write', args: { file_path: 'src/a.js' } })
  const files = feed.snapshot('s1').files
  assert.equal(files.length, 1)
  assert.equal(files[0].path, 'src/a.js')
  assert.equal(files[0].operation, 'write')
  assert.equal(files[0].count, 2)
})

test('activity: command classification and exit-code extraction', () => {
  assert.equal(classifyCommand('node --test test/a.mjs'), 'test')
  assert.equal(classifyCommand('npm test'), 'test')
  assert.equal(classifyCommand('pnpm run build'), 'build')
  assert.equal(classifyCommand('eslint src'), 'lint')
  assert.equal(classifyCommand('git status'), 'command')
  assert.equal(classifyCommand(''), 'command')
  assert.equal(extractExitCode('ok\nExit code: 2'), 2)
  assert.equal(extractExitCode('', { exitCode: 0 }), 0)
  assert.equal(extractExitCode('no code here'), undefined)
})

test('activity: tool verbs and target extraction', () => {
  assert.equal(activityVerbOf('write', {}), 'editing code')
  assert.equal(activityVerbOf('read', {}), 'reading a file')
  assert.equal(activityVerbOf('grep', {}), 'searching the project')
  assert.equal(activityVerbOf('mcp__browser__browser_navigate', {}), 'using the browser')
  assert.equal(activityVerbOf('pwsh', { command: 'git status' }), 'running a command')
  assert.equal(targetPathOf('write', { file_path: 'a\\b\\c.js' }), 'a/b/c.js')
  assert.equal(targetPathOf('read', { path: 'x.js' }), 'x.js')
  assert.equal(targetPathOf('pwsh', { command: 'ls' }), undefined)
})

test('activity: an unknown session reads as idle rather than throwing', () => {
  const feed = new ActivityFeed()
  const snapshot = feed.snapshot('never-seen')
  assert.equal(snapshot.idle, true)
  assert.equal(snapshot.current, null)
  assert.deepEqual(snapshot.commands, [])
})

// ── watcher ────────────────────────────────────────────────────────────────

test('watcher: an unreadable root reports itself unhealthy instead of throwing', () => {
  const watcher = watchWorkspace({
    root: '/definitely/not/a/real/path/for/tests',
    onChange() {},
    logger: { warn() {} },
  })
  assert.equal(watcher.healthy, false)
  watcher.close()
  // Closing twice must be safe: teardown can race with a failed start.
  watcher.close()
})
