# Agent Team — Manager/Worker orchestration for DeepSeek Harness

Status: implemented, host-plane engine + client dashboard.
Owner: local deployment (`~/.dsh/plugins/agent-team`), mounted from the home patch
layer `~/.dsh/cordis.patch.yml`.

This document records **what already existed**, **what this adds**, and **why each
piece sits where it does**. It is written for a subagent that is handed one
assignment and needs the architectural context without the whole conversation.

---

## 1. The existing architecture this builds on

DSH is a Cordis composition: every capability is a plugin row in a `cordis.yml`,
composed as layered patches (`dsh-base` → `dsh-web-app` → profile patch → home
patch). Two planes decide where a row belongs:

- **Host composition** — process-wide registries and anything crossing sessions:
  `agents`, `sessions`, `sessionPersistence`, `sessionProjections`, `tools`,
  `systemPrompt`, `skills`, `subagents` (+ providers), `jobs`, `approval`,
  `sandbox*`, `fs`, `webServer`, `storageDomain`, the model route.
- **Agent preset** — what *one session* contributes to those registries: its
  model-facing tool rows, persona, prompt sections, compaction. The roster
  (`ctx.agentPresets`) mounts a preset once under a standing scope and every
  session naming it joins by scope parentage.

Seams this system reuses (nothing here is re-invented):

| Seam | What it already gives us |
|---|---|
| `ctx.subagents` | Named provider registry. `start(name, request)` → a **real** published child agent + session, `result`, `dispose()`. `listChildren` / `listDescendants` enumerate durable children. |
| `SubagentStartRequest` | `prompt`, `parent` (the exact live Boss Agent), `signal`, `agentOptions` (`provider`/`model`/`maxTokens`), `outputSchema` (enforced structured final result), `toolFilter` (child-scoped tool allow/deny), `persona` (per-child persona section), `maxDepth`. |
| `spawn` provider | `inheritsParentContext: false` — a spawned child **does not** see the parent conversation. This is what makes bounded context isolation the natural default rather than a policy we enforce by hand. |
| Delegated policy snapshot | Every child's sandbox override and approval policy are fixed at the delegation boundary; approval is pinned to `never` so a child cannot silently widen its own scope. |
| `ctx.tools` | Global + scoped registry. A plain host plugin context registers into the **global layer**, so preset agents (including subagents) see the tool. `restrict()` / `guard()` / `pre-execute` waterfall available. |
| `ctx.systemPrompt` | `section()` / `context()` / `variable()` registries, scope-layered. |
| `ctx.sessionPersistence` | Append-only durable session log (`~/.dsh/sessions/**`). Child transcripts are durable and re-openable by id. |
| `ctx.webServer` | `register({ kind, path, handler })` — plain HTTP routes on the existing server. No second server is started. |
| `ctx.jobs`, `ctx.approval`, `ctx.userQuestions` | Background job registry, out-of-band approval, the harness's WAITING_FOR_USER question channel. |
| Client slots | `ctx.slots.register({ name, inject }, Component)` in a `dsh.client` plugin's browser half. |
| Dynamic Cordis plugins | Not used here: they are session-scoped and do not survive a restart, and this system must. |

### The Boss Agent is the main chat — this is a fact of the existing runtime

`ctx.agents` keys every agent by its `SessionId`, and a session's agent is created
by `dsh-agent-loop`. A new chat in the Web GUI **is** a new top-level Agent with
its own session, its own conversation history, its own tool catalog, and its own
model. There is no second chat surface and none is added. Therefore:

- one new chat = one Boss Agent session, for free;
- session isolation is the harness's own (`SessionId` keys every store we keep);
- the Boss Agent's authority among its children is the exact live `Agent`
  identity that `ctx.subagents.start()` requires in `request.parent`;
- clarifications flow through the harness's own user-question channel, and the
  whole task graph is preserved because it is persisted keyed by session id.

What was **missing** and is what this system adds: there was no way for the Boss
Agent to hold a task dependency graph, dispatch role-specialized work with
bounded context and file ownership, evaluate returned results against acceptance
criteria, detect overlapping edits, survive a restart, or show the user any of it.
`subagent` / `workflow` / `ralph` delegate calls; none of them is an orchestrator
with durable state.

---

## 2. What this adds, and where it sits

### Host plane (durable, process-wide)

Row in `~/.dsh/cordis.patch.yml`:

```yaml
- id: agent-team
  name: 'file:///C:/Users/USER/.dsh/plugins/agent-team/index.js'
  config: { ... }
```

Host plane is required, not preferred: `subagents`, `agents`, `sessions`,
`sessionPersistence`, `tools`, `systemPrompt`, `webServer` and `fs` are all host
services, and an agent-preset `isolate` realm would hide every one of them. The
row publishes **no** service (no root-realm collision risk): the engine lives in
the plugin's own module scope, keyed by `SessionId`.

| File | Responsibility |
|---|---|
| `index.js` | Cordis plugin body: config, tool registration, prompt section, web routes, SSE, wiring. |
| `graph.js` | Pure task-graph model: states, transitions, readiness, dependency resolution, cycle detection, ownership overlap. No I/O. |
| `roles.js` | Role registry: persona, tool policy, result JSON Schema, verification requirements. |
| `context.js` | Bounded context-pack builder — the context-isolation boundary. |
| `engine.js` | Dispatcher: bounded concurrency queue, real `ctx.subagents.start()`, retries, progress detection, budgets, cancellation. |
| `store.js` | Durable per-session state: atomic JSON writes, debounced, resume on first touch. |
| `workspace.js` | File ownership snapshot + actual-change diffing + overlap detection. |
| `test/*.test.mjs` | `node:test` suites, including the 12 acceptance scenarios. |

### Client plane (durable browser UI)

A separate dual-face package at
`~/.dsh/profiles/node_modules/dsh-agent-team-dashboard/`. Its node half is an
empty `apply`; its browser half is a hand-written plain-JS module in the
`window.__ModuleLoader__.load({ id, factory })` format, so **no bundler is
needed**. Rows:

```yaml
- id: agent-team-dashboard
  name: 'dsh-agent-team-dashboard'
```

The dashboard **adds** to the existing workspace and replaces nothing:

- `conversation.session.header.actions` — one per-session "Team" button (an
  additive list slot, `replaceRisk: none`).
- `shell.overlay` — the panel itself, a frame-wide floating layer
  (`replaceRisk: none`), so the chat stays the primary surface.

Data comes from ordinary same-origin HTTP routes registered on the existing
`webServer` (`/api/agent-team/state`, `/api/agent-team/events` as SSE,
`/api/agent-team/command`). No fabricated progress: the panel renders exactly the
persisted engine state.

---

## 3. The orchestration lifecycle

```
Boss Agent (main chat)                      agent-team engine                real subagents
──────────────────────                      ───────────────────              ──────────────
team_plan(goal, criteria, tasks)  ─────────▶ graph validated, persisted
                                            cycles/dep/ownership checked
team_dispatch()                   ─────────▶ ready tasks → bounded queue ──▶ ctx.subagents.start(role)
                                            (concurrency cap, budget)
                                                          │
                                            subagent/start, subagent/end,
                                            tool calls observed live ──▶ SSE ──▶ dashboard
                                            │
                                            context pack built per task
                                            (bounded, task-specific)
                                                          │
                                            child returns outputSchema result
team_collect()                    ◀───────── results recorded, criteria
                                            marked verified ONLY with evidence
team_integrate()                  ◀───────── actual diffs vs declared ownership,
                                            overlaps → conflicts
team_state()                      ◀───────── canonical state
```

Task states: `pending` → `ready` → `running` → `awaiting-review` → `completed`,
plus `blocked`, `failed`, `cancelled`.

- `ready` = every dependency `completed`.
- `blocked` = some dependency `failed`/`cancelled` (unlocked only by an explicit
  Boss re-plan, never silently).
- `awaiting-review` = the child reported completion; the Boss has **not** yet
  accepted it. A child saying "done" never moves a task to `completed`.

---

## 4. Context isolation (the important one)

A spawned child already starts from an empty conversation. This system decides
what goes **in**, and it is a bounded, task-specific pack — never the Boss
transcript:

```
objective          the task's own objective + acceptance criteria
role               role persona (shadows the deployment persona for this child)
project            compact architectural facts from the knowledge base,
                   retrieved by tag/file match — not the whole knowledge base
files              content of the declared contextRefs files, read fresh at
                   dispatch time, byte-capped, with a truncation notice
constraints        ownership boundaries, mustNotTouch, user requirements
decisions          Boss decisions already made that this task depends on
verification       required commands / tests / browser checks
reporting          the exact result contract the child must emit
```

Deliberately excluded: the parent conversation, sibling tasks' transcripts,
unrelated tool output, full documentation dumps. Requirements, security
constraints and architectural decisions are **never** truncated away — the
byte cap applies to source excerpts only, and a truncated file says so that the
child can request more with `agent_team_context`.

Targeted context expansion: a child that needs more files does not get the whole
repository; it emits `needs-context` in its result (or the Boss re-dispatches
with an extended `contextRefs`). The Boss is the only party that widens context.

---

## 5. Safety model

- **File ownership.** Each implementation task declares `create` / `modify` /
  `readOnly` / `mustNotTouch` globs. `graph.js` refuses a plan that puts two
  concurrently-eligible tasks on the same writable path, and `workspace.js`
  compares what the children *actually* changed against the declaration.
- **Change isolation.** Preferred: the deployment's `danger-full-access` policy
  means children share the working tree, so isolation is achieved by ownership +
  diff inspection rather than worktrees (worktrees are used only when git is
  available and the task opts in). Uncommitted user changes are snapshotted
  before dispatch and never reset or cleaned.
- **Bounded delegation.** `maxDepth: 1` for every child: a child cannot spawn
  grandchildren through this engine. Concurrency, attempts, task count and
  tokens are all capped by config.
- **Progress detection.** A task whose result contains no new evidence twice in
  a row is escalated to the Boss as a stall rather than retried forever.
- **Destructive actions.** Children keep the harness's own delegated policy
  (approval pinned to `never`), so a child cannot get permission the Boss did
  not already hold, and cannot prompt the user.

---

## 6. Known limitations (honest list)

See `README.md` § *What remains incomplete*.
