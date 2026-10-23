# Agent Team — Manager/Worker orchestration for DeepSeek Harness

A Boss Agent in the **existing main chat**, delegating role-specialized work to
**real sub-agents**, with a durable task dependency graph, bounded context
isolation, file-ownership conflict detection, and a live panel in the existing
workspace.

- Host engine: `~/.dsh/plugins/agent-team/` (mounted from `~/.dsh/cordis.patch.yml`)
- Dashboard: `~/.dsh/profiles/node_modules/dsh-agent-team-dashboard/`
- Architecture: [`ARCHITECTURE.md`](./ARCHITECTURE.md)

---

## The main chat IS the Boss Agent

Nothing here creates a second chat, a background manager, or a parallel
interface. The tools register into the tool registry's **global layer**, so every
agent that has them composed is the Boss for its own session, and every piece of
state is keyed by `Agent.id` — which *is* the session id. "One new chat = one
Boss Agent session" is therefore already true of `ctx.agents` and
`dsh-agent-loop`; this system inherits it rather than re-implementing it.

| Requirement | How it holds |
|---|---|
| User talks only to the Boss | The chat is untouched. The panel is an optional inspector. |
| Sub-agents are workers, not alternative chats | `ctx.subagents.start()` publishes a real child agent in its own session. |
| Results return to the parent | `Agent.followup()` / `steer()` / `inject()` deliver a notice into the Boss's own turn stream. |
| Loop belongs to the Boss lifecycle | Worker settlement notices drive the Boss's next step; nothing external decides completion. |
| Clarifications go to the same chat | A worker returns `status: needs-input`; the Boss asks the user and records the answer with `team_control answer`. |
| Session isolation | Every store is keyed by session id; nothing is shared but the plugin instance. |
| Existing chat experience preserved | Two `replaceRisk: none` additive slots. No shipped UI is replaced. |

## The seven tools

| Tool | Purpose |
|---|---|
| `team_plan` | Record goal, acceptance criteria, task graph, roles, ownership, knowledge. Rejects cycles, duplicate ids, unknown deps, and ownership overlaps. |
| `team_state` | Read canonical state. Never a worker's claim. |
| `team_dispatch` | Start ready tasks. Bounded concurrency, ownership-safe, real sub-agents. Returns immediately; workers report back. |
| `team_review` | Accept/reject with **mandatory evidence**; verify or fail acceptance criteria. |
| `team_integrate` | Real working-tree diff, observed overlaps, boundary escapes, baseline subtraction. |
| `team_knowledge` | Structured project memory. `constraint`/`requirement`/`security`/`decision`/`architecture` entries are inlined in **every** assignment, in full. |
| `team_control` | `cancel-task`, `stop`, `resume`, `answer`, `reset`. |

## The eight roles

`research`, `implementation`, `testing`, `review`, `documentation`,
`browser-test`, `debug`, `performance`.

A role is not a label on a model response. It changes the child's actual
composition through three levers the subagent seam provides:

1. `persona` — a per-child prompt section that **shadows** the deployment persona.
2. `toolFilter` — a child-scoped `tools.restrict()`; a research agent has no write
   tools and cannot execute one even if it tries.
3. `outputSchema` — the child's final answer is validated, so the Boss gets
   structured evidence instead of prose to re-parse.

Every role is also `maxDepth: 1`, so a worker cannot delegate further.

## Context isolation

A spawned child starts with an **empty** conversation (`spawn` provider,
`inheritsParentContext: false`). The pack decides what goes in:

```
objective + task acceptance criteria
overall goal + ALL overall acceptance criteria
boundaries (create / modify / readOnly / mustNotTouch)
mandatory knowledge (constraint / requirement / security / decision / architecture) — never truncated
relevant knowledge (tag + path matched, bounded)
source excerpts (byte-capped per file and in total, with an explicit truncation notice)
the role's actual tool surface
the exact result contract
```

Excluded: the parent transcript, sibling transcripts, unrelated tool output,
duplicated docs. A child that needs more context says so in `decisionsNeeded`
rather than guessing; only the Boss widens context.

## Verification performed

**Automated — `node --test test/orchestration.test.mjs`: 32/32 passing.**

| Scenario | Test |
|---|---|
| 1 one task, no team | `scenario 1` — exactly one worker started |
| 2 decomposition | `scenario 2` — 3 independent tasks all ready, 0 conflicts |
| 3 concurrency | `scenario 3`, `3b` — cap honoured, high-water mark equals cap |
| 4 dependencies | `scenario 4` — dependent task never starts on a mere claim |
| 5 context isolation | `scenario 5`, `5b`, `5c` — sibling objective absent, constraint survives a 50-byte budget, roles restricted |
| 6 conflicting edits | `scenario 6`, `6b`, `6c`, `6d` — overlap deferred, observed overlaps reported, baseline protects the user's work, destructive shell recognised |
| 7 failed implementation | `scenario 7` — returns to `ready`, then `failed` when attempts exhaust |
| 8 review of a planted defect | harness half automated (`scenario 8`); **model half verified live — see below** |
| 9 clarification pause/resume | `scenario 9` — survives a reload from disk, graph intact |
| 10 cancellation | `scenario 10`, `10b` — cancelled task never re-dispatched; stop blocks dispatch |
| 11 restart recovery | `scenario 11`, `11b` — in-flight → ready with a strike, evidence preserved, corrupt doc parked |
| 12 refuses false success | `scenario 12`, `12b` — completion refused while any criterion lacks evidence |

**Live, through the tools, with real sub-agents** (`team_plan` → `team_dispatch`
→ `team_review`, in the running GUI):

- Three real child agents were published via `ctx.subagents.start()` across two
  orchestration rounds. **No fake or relabelled model call was involved.**
- Round 1 dispatched an `implementation` worker and a `review` worker. Both
  settled; both were accepted only after I re-verified their claims myself.
- Round 2 was a **blind** single-task review: a fresh fixture with zero comments
  and no hints anywhere in the source.
- The reviewer identified **both** planted defects with exact line numbers
  (`sum.mjs:3` off-by-one bound, `sum.mjs:10` unguarded division), the concrete
  wrong output for named inputs (`sum([1,2,3])=3`, `sum([5])=0`, `average([])=NaN`,
  `average([2,4])=1`), and the silent-failure property
  (`typeof average([]) === 'number'`). I reproduced every number independently.
- `team_review` moved both rounds to *complete* only after criteria carried
  evidence — and refused earlier when they did not.

**Caveat on independence, stated plainly:** in round 1 my fixture carried a header
comment that named both defects in prose, so that round proved the *pipeline*, not
independence — and the reviewer itself pointed this out rather than taking the
easy win. Round 2 removed the comment; the source had no hints. The reviewer
disclosed that it opened the worker-written `NOTES.md` (which paraphrases the
contract and so hints at both defects) only *after* finishing its own analysis.

**Live, in the running GUI (Playwright, real Chrome):**

- `GET /api/agent-team/state` → `200`, correct `exists` semantics.
- The **Team** button renders in `conversation.session.header.actions` beside
  "Standard mode"; clicking opens the panel in `shell.overlay`.
- The panel rendered a real persisted orchestration document end to end
  (state file → HTTP → DOM): task graph with per-task status chips, roles,
  dependency annotations, attempts, sub-agent rows with file changes / tests /
  evidence, acceptance criteria with evidence, outstanding-blockers list, engine
  log, controls, usage.
- SSE reported `live`; **0 console errors**; CSS injected once; the scrim covers
  the viewport and is the topmost element (click-outside closes).

## Five defects found by testing (all fixed)

Three were caught by the automated suite; two only showed up in the **live** run,
which is why the live run mattered.

1. `context.js` added each knowledge entry's **own tags** to the match token set,
   so every tagged entry matched itself. The relevance filter was effectively off
   and the whole knowledge base shipped in every pack.
2. `engine.dispatch()` computed the eligible task list **once**, so two tasks with
   overlapping writable scopes both started in parallel — the exact collision
   ownership was supposed to prevent. Each start is now re-checked against the
   tasks the same batch already started.
3. `engine.idle()` could loop forever. It is now bounded and throws
   `wait-timeout`, so a `wait: true` call reports "still running" instead of
   hanging the Boss's step.
4. **Found live.** `snapshotScope()` walked a wildcard-free ownership entry as if
   it were a directory, so it called `listDir` on a *file* and observed nothing.
   Every task owning an exact filename therefore looked like it changed nothing.
   Exact paths are now probed with `stat` directly.
5. **Found live, by two workers independently.** The context pack and the change
   snapshot used `process.cwd()` instead of the **Boss session's** cwd. Under
   `dsh web` those differ, so source excerpts came back "not found" and freshly
   created files were reported as unconfirmed claims. Both workers reported the
   symptom in their own words — "The assignment's 'Context that could not be
   supplied' block claimed `at-fixture/sum.mjs` was not found. That was
   inaccurate" — which is how it was caught.

A sixth, latent: `team_integrate` reported "0 changes observed" whenever git was
unavailable, a false all-clear on the one report that decides integration. It now
falls back to what workers actually reported and observed.

A seventh, found on the first **cold boot** after installation: the dashboard
routes were registered by reading `ctx.get('webServer')` once during `apply` and
skipping registration when it came back `undefined`. On a warm HMR insert the
service always existed, so it worked; on a cold boot this row activated before the
`webserver` row, all seven tools registered normally, and all three routes
silently 404'd while the panel still claimed to be connecting. Registration now
waits for the service via `ctx.inject(['webServer'], …)`. **Reading an optional
service once at apply time is a race whenever the row is not a hard dependency** —
that is the general lesson, and it is why the dashboard failing loudly mattered.

An eighth, found on the second cold boot, and the most consequential of the two:
`cwdFor()` read `agent.session.meta.cwd` and `agent.session.cwd`. **`Session`
exposes `header`, not `meta`** — both reads were `undefined`, so it silently fell
back to the server process's own cwd. Under `dsh web` that is where the server was
launched, not the workspace, so every scope snapshot resolved against a
non-existent path and every source excerpt failed. Laundered through three layers
that read as "the worker changed nothing" and "context could not be supplied"
rather than as an error. It is now `agent.session.header.cwd`, with a
one-per-process warning when the fallback is genuinely needed. Same class as the
seventh: **a silent fallback on a wrong lookup is worse than a loud failure.**

A ninth, found by using it: `team_knowledge` returned `keys: undefined` when not
listing, which is not lossless JSON, so the call failed with
`value is not lossless JSON` *after* its writes had succeeded. The writes
persisted and only the projection failed — a confusing outcome produced purely by
an output-contract violation.

## What remains incomplete — honestly

1. **The cold-boot route fix needs one more restart.** HMR does not re-import a
   `file://` row, so a code change only loads on a fresh `dsh web` start. The
   seven tools work immediately; the dashboard routes appear only after the next
   restart. This is why the fixes are described by *when* they were found.
2. **Scenario 8's independence is good, not airtight.** See the caveat above: the
   source had no hints, but a worker-written `NOTES.md` paraphrased the contract
   and the reviewer read it after its own analysis. A fully sealed re-run (delete
   `NOTES.md`, single task) would close it.
3. **Change isolation is ownership + observation, not worktrees.** This deployment
   runs `danger-full-access` with one shared working tree, so workers genuinely
   share it. Conflict prevention is: declared-scope eligibility, observed-scope
   diffing, git baseline subtraction, and Boss-mediated resolution. There are no
   per-worker worktrees.
4. **No git in this workspace.** `team_integrate` correctly degrades to declared
   and observed changes, but the richer diff review only works in a repository.
5. **`FsInfo.version` is the change token.** If a backend returns a degenerate
   version, `diffSnapshots` falls back to size comparison.
6. **The panel's "live tool calls" feed needs the state to be cached**, so a
   worker spawned before the panel was opened may show no calls until a refresh.
7. **Token accounting is a placeholder.** `usage.tokens` is only incremented when a
   provider reports it; `tokenBudget` is stored but not enforced.
8. **`agentTeams` is not used.** A newer DSH ships an `agentTeams` service, but it
   is not mounted in this profile (it appears only in the shipped service-name
   catalog alongside other absent services such as `e2b` and `lsp`). This system is
   built on `ctx.subagents`, which is provably mounted, documented, and exercised.

## Running the tests

```powershell
cd "$env:USERPROFILE\.dsh\plugins\agent-team"
node --test test/orchestration.test.mjs
```

## Dashboard render fixture (test-only)

```powershell
node tools/dashboard-fixture.mjs <sessionId>          # write real state through graph.js + store.js
node tools/dashboard-fixture.mjs <sessionId> --clean  # delete it again
```
