# Code workspace — a live IDE surface inside the DSH dashboard

A third view tab beside **Chat** and **Trajectory**, showing the agent's real files
as it works: file tree, tabs, syntax-highlighted source, conflict-safe editing,
diffs, agent activity, command/test output — and one-click creation of new
files/folders straight from the tree header.

- Host plugin: `~/.dsh/plugins/code-workspace/`
- Browser package: `~/.dsh/profiles/node_modules/dsh-code-workspace-ui/`
- Mounted from: `~/.dsh/cordis.patch.yml` (rows `code-workspace`, `code-workspace-ui`)

## Why a view tab, and not a new screen

`conversation.view` is an additive list slot with `replaceRisk: none`, whose
occupants are `chat` (order 0) and `trajectory` (order 10). Registering a fresh id
at order 20 **adds** a tab — the requested workspace toggle — and touches nothing
the chat already renders. It also receives `sessionId` as a framework-standard
prop, which is what scopes the whole surface to one session's workspace.

## What is reused, not rebuilt

| Need | Existing facility |
|---|---|
| read / stat / list / write | `ctx.fs` — the same service `dsh-tool-fs` uses, so sandbox + observation policy still apply |
| write authorisation | `ctx.sandboxPolicy.resolve({ session })` — the session's immutable cwd is the write boundary |
| telling the harness a file was written | `ctx.emit('fs/observed', target, { present, version })` |
| HTTP transport | `ctx.webServer.register(...)` on the existing server — no second server |
| live push | SSE on that same server |
| agent activity + command results | `tools/pre-execute` (start) and `tools/result` (completion, output) |
| UI seat | `ctx.slots.register` into `conversation.view` |

New code is limited to what did not exist: a path jail, secret refusal, a
version-guarded save, a first-sight baseline vault, a line diff, a directory
watcher, and a syntax tokeniser. **No dependency was added** — the browser bundle
is hand-written plain JS in the `window.__ModuleLoader__.load` format.

## Safety properties

- **Path jail.** Every browser path is normalised (`..` resolved) and then
  re-checked against the workspace root; a sibling like `/ws-evil` is not inside
  `/ws`.
- **Secrets refused.** `.env*`, `id_rsa*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`,
  `.npmrc`, `.netrc`, `secrets*` and friends are refused *by name before being
  read*, on read and on write. No route serialises `process.env`.
- **No silent overwrite.** A read returns the backend's version token; a save must
  present it. Mismatch → `409` plus the current state, and the UI offers
  *Reload (discard mine)* or *Overwrite theirs*. An external change arriving while
  a draft is open is shown as a banner and never applied over the draft.
- **Bounded.** File display (2 MiB), directory listings, tree walk, search
  (files/hits), command output (20 000 chars), diff rows and the baseline vault are
  all capped, and every cap is reported in the UI rather than silently truncated.
- **Creation is jailed and policy-checked too.** `+ file` / `+ folder` in the tree
  header resolve through the same path jail; a credential-shaped name is refused
  before anything is written, an existing file is a `409` conflict (never an
  overwrite), a missing parent is a legible `404`, and folders are created
  recursively (`src/components` works in one step).

## Diffs without git

This workspace is not a git repository, so the baseline is **first sight wins**:
the content is captured either when the browser first reads a file, or
immediately before an agent `write`/`edit` tool changes it (`tools/pre-execute`
runs before the tool body). A missing baseline reports `available: false` — never
an empty diff that would read as "unchanged". Some degraded honestly:

| Situation | Reported as |
|---|---|
| baseline differs | `M` modified |
| tool wrote a path that did not exist | `A` added |
| path gone from disk | `D` deleted |
| changed, but no baseline to compare | `?` changed (kind unknown) |

## Verification performed

**Host tests — `node --test test/workspace.test.mjs`: 35/35 passing.** Covers the
jail (including the sibling-prefix escape and safe `..`), secret refusal, read
limits, the stale-save and delete-after-open paths, search modes, diff exactness
and hunk context, coarsening beyond the cell budget, vault first-sight and
eviction, activity correlation, exit-code extraction, and the sandbox-policy
regression (`resolve` must receive the session).

**In the real browser (Playwright, headed Chrome):**

- `Chat | Trajectory | Workspace` present; the workspace tab opens inside the
  existing session layout.
- Tree navigation, expansion, tabs, breadcrumb, 22–24 lines rendered.
- Syntax highlighting observed on real code (comments, keywords, numbers,
  operators, functions).
- **Live update without a refresh**: an external append appeared in the open
  editor (23 → 24 lines, `SECOND-PROBE`).
- **Diff**: `+2 −0 across 1 hunk(s)`, `@@ −19,3 +19,5 @@`, the added lines marked.
- **Concurrency guard**: external write while a draft was open → banner, draft
  preserved, save refused with `409`, and the external content survived on disk
  (`LOCAL-DRAFT` absent, `THEIRS` present).
- **Execution panel**: real `pwsh` calls with running/finished state, exit codes
  and durations; agent activity showing the current verb.
- `.env` and `.env.example` shown locked (🔒) in a real project tree.
- **Create**: `+ file` / `+ folder` in the tree header — a file created from the UI
  appeared in the tree and opened in a tab (empty body on disk), `browser-dir/sub`
  was created recursively, a duplicate name showed the host's `409` message inline
  with the input preserved, and the `*.tmpdir/…` atomic-write sibling never
  produced a `400` (the watcher and the client both filter it).
- The only console error was the browser logging the intentional `409`.

## Known limitations

1. **RESOLVED — dashboard saves work.** An earlier build resolved the sandbox policy
   without the session, so every save was denied as "outside the workspace". With
   `resolve({ session })` the session's immutable cwd is the write boundary. Verified
   in the running process: `PUT /api/code-workspace/file` -> `200` with a real version
   token, a **stale** save -> `409`, and a secret path -> `403`. The earlier caveat
   about a `file://` row needing a restart was wrong in practice: bumping `?rev` does
   eventually remount the row, and these host-side behaviours are now live.
2. **A running command's stdout is not streamed.** The harness reports a command
   result once, at completion, so a running command shows its command line and
   start time, and its output appears when it finishes. Nothing is fabricated in
   between.
3. **No git integration.** Diffs are baseline-based; a real `git diff` would be
   better and is the obvious next step where a repository exists.
4. **No worktrees.** Editing is in-place, guarded by the version check.
5. **Change badges are session-scoped**, not repository-scoped: a file created
   before this session is `?` until a baseline exists.
6. **The watcher is `fs.watch` recursive.** If a platform refuses it, the UI says
   "file watching unavailable — use Refresh" rather than pretending to be live.
