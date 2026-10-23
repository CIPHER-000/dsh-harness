// Agent Team dashboard — the browser half.
//
// ── Placement ─────────────────────────────────────────────────────────────
// Two additive slots, neither of which replaces shipped UI:
//
//   conversation.session.header.actions  one "Team" button beside the title
//                                        (`replaceRisk: none`, user id)
//   shell.overlay                        the panel itself, a frame-wide
//                                        floating layer (`replaceRisk: none`)
//
// The session-scoped button receives `sessionId` from the framework's standard
// session kit; the root-scoped overlay does not, so the two share this module's
// store. That is also why the panel renders `null` while closed — the same shape
// the shipped popup/menu entries use.
//
// ── Honesty ───────────────────────────────────────────────────────────────
// Every number, status and file path below comes from
// `GET /api/agent-team/state` and the `/api/agent-team/events` stream, i.e. from
// the persisted engine state. Nothing here is derived from the chat transcript
// or estimated. When the backend has no orchestration for the session the panel
// says so instead of showing an empty shell that looks like progress.
//
// ── Format ────────────────────────────────────────────────────────────────
// A hand-written bundle in the loader's module format, so this needs no
// bundler: plain `React.createElement`, no JSX, no TypeScript. `require` resolves
// the shell's module table (`react`, `react-dom`, …).

window.__ModuleLoader__.load({
  id: 'dsh-agent-team-dashboard',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    // ── styles ─────────────────────────────────────────────────────────────
    const CSS = `
.at_root{display:inline-flex;align-items:center}
.at_btn{display:inline-flex;align-items:center;gap:5px;min-height:28px;padding:3px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;cursor:pointer}
.at_btn:hover,.at_btn:focus-visible{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3)}
.at_btnOn{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3)}
.at_dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary);flex:none}
.at_dotRun{background:#2f9e6f;box-shadow:0 0 0 3px rgba(47,158,111,.18)}
.at_dotWait{background:#c08a2e}
.at_dotFail{background:#c0453b}
.at_scrim{position:fixed;inset:0;background:rgba(0,0,0,.28);z-index:2147483000}
.at_panel{position:fixed;top:64px;right:16px;bottom:16px;width:min(560px,calc(100vw - 32px));z-index:2147483001;display:flex;flex-direction:column;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-specific-menu,#1b1b1d);box-shadow:var(--dsw-shadow-lv3);color:var(--dsw-alias-label-primary);font-size:12px;line-height:17px;overflow:hidden}
.at_head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none}
.at_title{font-weight:600;font-size:13px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.at_phase{flex:none;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-fill-l2);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:17px;text-transform:uppercase;letter-spacing:.04em}
.at_x{flex:none;border:0;background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer;font-size:15px;line-height:1;padding:2px 4px;border-radius:5px}
.at_x:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-fill-l2)}
.at_body{flex:1;overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:12px;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2)}
.at_sec{display:flex;flex-direction:column;gap:6px}
.at_h{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);font-weight:600}
.at_goal{white-space:pre-wrap;color:var(--dsw-alias-label-secondary)}
.at_row{display:flex;gap:8px;align-items:flex-start;padding:7px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-fill-l1,rgba(255,255,255,.02))}
.at_rowCol{flex-direction:column;gap:5px}
.at_rowMain{flex:1;min-width:0}
.at_id{font-family:var(--dsw-font-mono,ui-monospace,monospace);color:var(--dsw-alias-label-primary)}
.at_role{flex:none;padding:0 5px;border-radius:4px;background:var(--dsw-alias-fill-l2);color:var(--dsw-alias-label-secondary);font-size:10px;line-height:15px;white-space:nowrap}
.at_st{flex:none;font-size:10px;line-height:15px;padding:0 5px;border-radius:4px;white-space:nowrap;border:1px solid transparent}
.at_st_ready{color:#c08a2e;background:rgba(192,138,46,.14)}
.at_st_running{color:#2f9e6f;background:rgba(47,158,111,.16)}
.at_st_awaiting-review{color:#3f7fd0;background:rgba(63,127,208,.16)}
.at_st_completed{color:#2f9e6f;background:rgba(47,158,111,.1)}
.at_st_failed{color:#c0453b;background:rgba(192,69,59,.16)}
.at_st_blocked{color:#c0453b;background:rgba(192,69,59,.1)}
.at_st_cancelled,.at_st_pending{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-fill-l2)}
.at_title2{color:var(--dsw-alias-label-primary)}
.at_meta{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.at_mono{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary)}
.at_err{color:#c0453b}
.at_ok{color:#2f9e6f}
.at_warn{color:#c08a2e}
.at_list{margin:0;padding-left:16px;color:var(--dsw-alias-label-secondary)}
.at_acts{display:flex;gap:6px;flex-wrap:wrap}
.at_act{min-height:24px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:0 0;color:var(--dsw-alias-label-secondary);font-size:11px;cursor:pointer}
.at_act:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3)}
.at_actDanger:hover{color:#c0453b;border-color:#c0453b}
.at_empty{color:var(--dsw-alias-label-tertiary);padding:14px 2px;text-align:center}
.at_bar{height:4px;border-radius:2px;background:var(--dsw-alias-fill-l2);overflow:hidden;flex:1}
.at_barFill{height:100%;background:#3f7fd0}
.at_foot{flex:none;display:flex;gap:8px;align-items:center;padding:8px 12px;border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);font-size:11px}
`

    const STYLE_ID = 'dsh-agent-team-dashboard/panel.css'
    if (typeof document !== 'undefined') {
      const existing = document.querySelector('style[data-plugin-css=' + JSON.stringify(STYLE_ID) + ']')
      if (existing === null) {
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-agent-team-dashboard'
        tag.dataset.pluginCss = STYLE_ID
        tag.textContent = CSS
        document.head.appendChild(tag)
      }
    }

    // ── shared store (the button is session-scoped, the panel is root-scoped) ─
    const EVENT_RING = 160
    let state = {
      open: false,
      sessionId: null,
      data: null,
      error: null,
      loading: false,
      connected: false,
      events: [],
      now: Date.now(),
    }
    const listeners = new Set()

    function setState(patch) {
      state = Object.assign({}, state, patch)
      for (const listener of listeners) {
        try {
          listener()
        } catch (e) {
          /* a broken subscriber must not break the panel */
        }
      }
    }

    function subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }

    function snapshot() {
      return state
    }

    /** Read the shared store from a component. */
    function useStore() {
      return React.useSyncExternalStore(subscribe, snapshot, snapshot)
    }

    // ── transport ──────────────────────────────────────────────────────────
    let stream = null
    let refreshTimer = null
    let tickTimer = null

    function stopStream() {
      if (stream !== null) {
        try {
          stream.close()
        } catch (e) {
          /* already closed */
        }
        stream = null
      }
      if (tickTimer !== null) {
        clearInterval(tickTimer)
        tickTimer = null
      }
      setState({ connected: false })
    }

    function scheduleRefresh() {
      if (refreshTimer !== null) return
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        void refresh()
      }, 220)
    }

    async function refresh() {
      const sessionId = state.sessionId
      if (sessionId === null) return
      setState({ loading: true })
      try {
        const response = await fetch('/api/agent-team/state?sessionId=' + encodeURIComponent(sessionId), {
          headers: { accept: 'application/json' },
        })
        if (!response.ok) throw new Error('state request failed: ' + response.status)
        const data = await response.json()
        if (state.sessionId !== sessionId) return
        setState({ data, error: null, loading: false })
      } catch (error) {
        if (state.sessionId !== sessionId) return
        setState({ error: String((error && error.message) || error), loading: false })
      }
    }

    function connect(sessionId) {
      stopStream()
      setState({ sessionId, events: [], data: null, error: null })
      void refresh()
      try {
        stream = new EventSource('/api/agent-team/events?sessionId=' + encodeURIComponent(sessionId))
        stream.onopen = () => setState({ connected: true })
        stream.onerror = () => setState({ connected: false })
        stream.onmessage = (message) => {
          let payload
          try {
            payload = JSON.parse(message.data)
          } catch (e) {
            return
          }
          const events = state.events.concat([payload])
          if (events.length > EVENT_RING) events.splice(0, events.length - EVENT_RING)
          setState({ events })
          if (payload.type !== 'tool-call') scheduleRefresh()
        }
      } catch (error) {
        setState({ error: 'cannot open the event stream: ' + String((error && error.message) || error) })
      }
      tickTimer = setInterval(() => setState({ now: Date.now() }), 1000)
    }

    async function command(action, payload) {
      const sessionId = state.sessionId
      if (sessionId === null) return
      try {
        const response = await fetch('/api/agent-team/command', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // Same-origin guard on the host route: a cross-site post cannot set it.
            'x-agent-team': '1',
          },
          body: JSON.stringify(Object.assign({ sessionId, action }, payload || {})),
        })
        const data = await response.json()
        if (!response.ok) throw new Error(data && data.error ? data.error : 'command failed: ' + response.status)
        if (data && data.exists) setState({ data, error: null })
        else void refresh()
      } catch (error) {
        setState({ error: String((error && error.message) || error) })
      }
    }

    function openPanel(sessionId) {
      if (sessionId === null || sessionId === undefined) return
      const already = state.open && state.sessionId === sessionId
      if (already) {
        setState({ open: false })
        stopStream()
        return
      }
      setState({ open: true })
      connect(String(sessionId))
    }

    function closePanel() {
      setState({ open: false })
      stopStream()
    }

    // ── formatting helpers ─────────────────────────────────────────────────
    function ms(value) {
      if (!Number.isFinite(value) || value < 0) return '—'
      if (value < 1000) return value + 'ms'
      const seconds = Math.round(value / 1000)
      if (seconds < 60) return seconds + 's'
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return minutes + 'm' + (seconds % 60 ? ' ' + (seconds % 60) + 's' : '')
      return Math.floor(minutes / 60) + 'h' + (minutes % 60 ? ' ' + (minutes % 60) + 'm' : '')
    }

    function taskDuration(task, now) {
      const start = task.startedAt
      if (!Number.isFinite(start)) return '—'
      const end = Number.isFinite(task.settledAt) ? task.settledAt : now
      return ms(end - start)
    }

    function dotClass(data) {
      if (data === null || data === undefined) return 'at_dot'
      if (Array.isArray(data.running) && data.running.length > 0) return 'at_dot at_dotRun'
      if (data.pendingQuestion) return 'at_dot at_dotWait'
      if (Array.isArray(data.blockers) && data.blockers.length > 0) return 'at_dot at_dotFail'
      return 'at_dot'
    }

    function activeCount(data) {
      if (data === null || data === undefined) return 0
      return Array.isArray(data.running) ? data.running.length : 0
    }

    // ── the header button ──────────────────────────────────────────────────
    function TeamButton(props) {
      const view = useStore()
      const data = view.data
      const running = activeCount(data)
      const isThis = view.open && String(props.sessionId) === view.sessionId
      return h(
        'span',
        { className: 'at_root' },
        h(
          'button',
          {
            type: 'button',
            className: isThis ? 'at_btn at_btnOn' : 'at_btn',
            title: running > 0 ? 'Agent Team — ' + running + ' worker(s) running' : 'Agent Team — orchestration panel',
            'aria-expanded': isThis ? 'true' : 'false',
            onClick: () => openPanel(props.sessionId),
          },
          h('span', { className: isThis ? dotClass(data) : 'at_dot' }),
          'Team',
          running > 0
            ? h('span', { className: 'at_meta', style: { marginLeft: 2 } }, String(running))
            : null,
        ),
      )
    }

    // ── the panel ──────────────────────────────────────────────────────────
    function TeamPanel() {
      const view = useStore()
      if (!view.open || view.sessionId === null) return null
      const data = view.data
      return h(
        React.Fragment,
        null,
        h('div', { className: 'at_scrim', onClick: closePanel }),
        h(
          'div',
          {
            className: 'at_panel',
            role: 'dialog',
            'aria-label': 'Agent Team orchestration',
            onClick: (event) => event.stopPropagation(),
          },
          h(
            'div',
            { className: 'at_head' },
            h('span', { className: dotClass(data) }),
            h('span', { className: 'at_title' }, data && data.goal ? data.goal : 'Agent Team'),
            data ? h('span', { className: 'at_phase' }, String(data.phase || '—')) : null,
            h('button', { type: 'button', className: 'at_x', onClick: closePanel, title: 'Close' }, '\u00d7'),
          ),
          h(
            'div',
            { className: 'at_body' },
            view.error !== null ? h('div', { className: 'at_err at_mono' }, view.error) : null,
            data === null
              ? h('div', { className: 'at_empty' }, view.loading ? 'Loading orchestration state…' : 'No state yet.')
              : h(PanelBody, { data, events: view.events, now: view.now }),
          ),
          h(
            'div',
            { className: 'at_foot' },
            h('span', null, view.connected ? 'live' : 'disconnected'),
            h('span', null, '·'),
            h('span', { className: 'at_mono', style: { fontSize: 10 } }, view.sessionId),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', className: 'at_act', onClick: () => void refresh() }, 'Refresh'),
          ),
        ),
      )
    }

    function PanelBody(props) {
      const { data, events, now } = props
      if (data.exists === false) {
        return h(
          'div',
          { className: 'at_sec' },
          h('div', { className: 'at_empty' }, 'No orchestration for this session yet.'),
          h(
            'div',
            { className: 'at_meta' },
            'The Boss Agent creates one by calling ',
            h('span', { className: 'at_mono' }, 'team_plan'),
            '. This panel only ever renders persisted engine state — it never guesses.',
          ),
        )
      }
      const tasks = Array.isArray(data.tasks) ? data.tasks : []
      const criteria = Array.isArray(data.criteria) ? data.criteria : []
      const conflicts = Array.isArray(data.conflicts) ? data.conflicts.filter((c) => !c.resolved) : []
      const verified = criteria.filter((c) => c.status === 'verified').length
      const workerEvents = events.filter((event) => event.type === 'tool-call').slice(-12).reverse()

      return h(
        React.Fragment,
        null,
        // ── Boss ──
        h(
          'div',
          { className: 'at_sec' },
          h('div', { className: 'at_h' }, 'Boss Agent (this chat)'),
          h(
            'div',
            { className: 'at_row at_rowCol' },
            h('div', { className: 'at_goal' }, data.goal || '(no goal recorded)'),
            h(
              'div',
              { className: 'at_meta' },
              'phase ',
              String(data.phase || '—'),
              data.stopped ? ' · STOPPED' : '',
              ' · ',
              String(activeCount(data)),
              ' worker(s) running',
              ' · ',
              String(criteria.length === 0 ? 0 : verified),
              '/',
              String(criteria.length),
              ' criteria verified',
            ),
          ),
        ),

        // ── acceptance criteria ──
        criteria.length > 0
          ? h(
              'div',
              { className: 'at_sec' },
              h('div', { className: 'at_h' }, 'Acceptance criteria'),
              h(
                'div',
                { className: 'at_bar', title: verified + '/' + criteria.length },
                h('div', {
                  className: 'at_barFill',
                  style: { width: criteria.length === 0 ? '0%' : Math.round((verified / criteria.length) * 100) + '%' },
                }),
              ),
              ...criteria.map((criterion) =>
                h(
                  'div',
                  { key: criterion.id, className: 'at_mono' },
                  h(
                    'span',
                    {
                      className:
                        criterion.status === 'verified' ? 'at_ok' : criterion.status === 'failed' ? 'at_err' : 'at_warn',
                    },
                    criterion.status === 'verified' ? '[x] ' : criterion.status === 'failed' ? '[!] ' : '[ ] ',
                  ),
                  criterion.text,
                  criterion.evidence ? h('div', { className: 'at_meta' }, '  evidence: ' + criterion.evidence) : null,
                ),
              ),
            )
          : null,

        // ── task graph ──
        h(
          'div',
          { className: 'at_sec' },
          h('div', { className: 'at_h' }, 'Task plan & dependency graph'),
          tasks.length === 0
            ? h('div', { className: 'at_empty' }, 'No tasks planned.')
            : h(PanelGraph, { tasks, now }),
        ),

        // ── sub-agents ──
        h(
          'div',
          { className: 'at_sec' },
          h('div', { className: 'at_h' }, 'Sub-agents'),
          tasks.filter((task) => task.subagentId || task.status !== 'pending').length === 0
            ? h('div', { className: 'at_empty' }, 'No sub-agent has been spawned yet.')
            : h(PanelWorkers, { tasks, events, now }),
        ),

        // ── conflicts ──
        conflicts.length > 0
          ? h(
              'div',
              { className: 'at_sec' },
              h('div', { className: 'at_h' }, 'Unresolved conflicts (' + conflicts.length + ')'),
              ...conflicts.slice(-12).map((conflict, index) =>
                h(
                  'div',
                  { key: index, className: 'at_mono at_err' },
                  String(conflict.kind) + ' · ' + (conflict.tasks || []).join(' vs ') + ' · ' + (conflict.paths || []).join(' vs '),
                ),
              ),
            )
          : null,

        // ── blockers ──
        Array.isArray(data.blockers) && data.blockers.length > 0
          ? h(
              'div',
              { className: 'at_sec' },
              h('div', { className: 'at_h' }, 'Outstanding before completion'),
              h(
                'ul',
                { className: 'at_list' },
                ...data.blockers.slice(0, 12).map((reason, index) => h('li', { key: index }, reason)),
              ),
            )
          : null,

        // ── pending question ──
        data.pendingQuestion
          ? h(
              'div',
              { className: 'at_sec' },
              h('div', { className: 'at_h' }, 'Waiting for you'),
              h('div', { className: 'at_mono at_warn' }, String(data.pendingQuestion.question || '')),
              h(
                'div',
                { className: 'at_meta' },
                'Task ',
                String(data.pendingQuestion.taskId || '—'),
                ' · answer it in the chat; the Boss records it with ',
                h('span', { className: 'at_mono' }, 'team_control answer'),
                '.',
              ),
            )
          : null,

        // ── live worker tool calls ──
        h(
          'div',
          { className: 'at_sec' },
          h('div', { className: 'at_h' }, 'Live tool calls'),
          workerEvents.length === 0
            ? h('div', { className: 'at_meta' }, 'No worker tool call observed yet.')
            : workerEvents.map((event, index) =>
                h(
                  'div',
                  { key: index, className: 'at_mono' },
                  new Date(event.at).toLocaleTimeString() +
                    '  ' +
                    String(event.taskId) +
                    '  ' +
                    String(event.tool) +
                    (event.target ? '  ' + String(event.target).slice(0, 70) : ''),
                ),
              ),
        ),

        // ── engine log ──
        Array.isArray(data.log) && data.log.length > 0
          ? h(
              'div',
              { className: 'at_sec' },
              h('div', { className: 'at_h' }, 'Engine log'),
              ...data.log.slice(-14).map((entry, index) =>
                h(
                  'div',
                  { key: index, className: 'at_meta at_mono' },
                  new Date(entry.at).toLocaleTimeString() +
                    ' ' +
                    String(entry.kind) +
                    (entry.taskId ? ' ' + entry.taskId : '') +
                    (entry.note ? ' — ' + entry.note : ''),
                ),
              ),
            )
          : null,

        // ── controls ──
        h(
          'div',
          { className: 'at_sec' },
          h('div', { className: 'at_h' }, 'Controls'),
          h(
            'div',
            { className: 'at_acts' },
            data.stopped
              ? h(
                  'button',
                  { type: 'button', className: 'at_act', onClick: () => void command('resume') },
                  'Resume orchestration',
                )
              : h(
                  'button',
                  {
                    type: 'button',
                    className: 'at_act at_actDanger',
                    onClick: () => void command('stop', { reason: 'stopped from the dashboard' }),
                  },
                  'Stop orchestration',
                ),
            ...(Array.isArray(data.running) ? data.running : []).map((entry) =>
              h(
                'button',
                {
                  key: entry.taskId,
                  type: 'button',
                  className: 'at_act at_actDanger',
                  onClick: () => void command('cancel-task', { taskId: entry.taskId, reason: 'cancelled from the dashboard' }),
                },
                'Cancel ' + entry.taskId,
              ),
            ),
          ),
          h(
            'div',
            { className: 'at_meta' },
            'Cancelling aborts and disposes that worker. Stopping aborts every worker and blocks new dispatches.',
          ),
        ),

        // ── usage ──
        h(
          'div',
          { className: 'at_sec' },
          h('div', { className: 'at_h' }, 'Usage'),
          h(
            'div',
            { className: 'at_mono' },
            'dispatches ' +
              String((data.usage && data.usage.dispatches) || 0) +
              '/' +
              String((data.budget && data.budget.maxDispatches) || '?') +
              '   concurrent cap ' +
              String((data.budget && data.budget.maxConcurrent) || '?') +
              '   agent time ' +
              ms((data.usage && data.usage.agentMs) || 0) +
              (data.usage && data.usage.tokens ? '   tokens ' + String(data.usage.tokens) : ''),
          ),
        ),
      )
    }

    function PanelGraph(props) {
      const { tasks, now } = props
      return h(
        React.Fragment,
        null,
        ...tasks.map((task) =>
          h(
            'div',
            { key: task.id, className: 'at_row' },
            h('span', { className: 'at_st at_st_' + String(task.status) }, String(task.status)),
            h(
              'span',
              { className: 'at_rowMain' },
              h('span', { className: 'at_id' }, String(task.id)),
              '  ',
              h('span', { className: 'at_title2' }, String(task.title)),
              h(
                'div',
                { className: 'at_meta' },
                (task.dependsOn && task.dependsOn.length > 0 ? 'after ' + task.dependsOn.join(', ') + ' · ' : '') +
                  'attempt ' +
                  String(task.attempt) +
                  '/' +
                  String(task.maxAttempts) +
                  ' · ' +
                  taskDuration(task, now),
              ),
              task.lastError ? h('div', { className: 'at_mono at_err' }, String(task.lastError)) : null,
            ),
            h('span', { className: 'at_role' }, String(task.role)),
          ),
        ),
      )
    }

    function PanelWorkers(props) {
      const { tasks, events, now } = props
      const workers = tasks.filter((task) => task.subagentId || task.reportStatus !== null || task.status === 'running')
      return h(
        React.Fragment,
        null,
        ...workers.map((task) => {
          const toolCalls = events.filter((event) => event.type === 'tool-call' && event.taskId === task.id).slice(-4).reverse()
          const files = Array.isArray(task.filesChanged) ? task.filesChanged : []
          return h(
            'div',
            { key: task.id, className: 'at_row at_rowCol' },
            h(
              'div',
              { style: { display: 'flex', gap: 8, alignItems: 'center', width: '100%' } },
              h('span', { className: 'at_st at_st_' + String(task.status) }, String(task.status)),
              h('span', { className: 'at_id', style: { flex: 1 } }, String(task.id)),
              h('span', { className: 'at_role' }, String(task.role)),
              h('span', { className: 'at_meta' }, taskDuration(task, now)),
            ),
            h(
              'div',
              { className: 'at_meta' },
              'sub-agent ',
              h('span', { className: 'at_mono' }, String(task.subagentId || '(not spawned)')),
              task.reportStatus ? ' · reported ' + String(task.reportStatus) : '',
            ),
            task.summary ? h('div', { className: 'at_mono' }, String(task.summary).slice(0, 400)) : null,
            files.length > 0
              ? h(
                  'div',
                  { className: 'at_meta' },
                  'files: ',
                  h(
                    'span',
                    { className: 'at_mono' },
                    files
                      .slice(0, 8)
                      .map((file) => String(file.action).charAt(0).toUpperCase() + ' ' + String(file.path))
                      .join(', ') + (files.length > 8 ? ' … +' + (files.length - 8) : ''),
                  ),
                )
              : null,
            Array.isArray(task.testsRun) && task.testsRun.length > 0
              ? h(
                  'div',
                  { className: 'at_meta' },
                  'tests: ',
                  task.testsRun
                    .slice(0, 4)
                    .map((test) => String(test.outcome) + ' ' + String(test.command))
                    .join(' · '),
                )
              : null,
            Array.isArray(task.evidence) && task.evidence.length > 0
              ? h('div', { className: 'at_meta at_ok' }, 'evidence: ' + task.evidence.slice(0, 3).join(' · ').slice(0, 300))
              : null,
            Array.isArray(task.blockers) && task.blockers.length > 0
              ? h('div', { className: 'at_meta at_warn' }, 'blockers: ' + task.blockers.join(' · '))
              : null,
            Array.isArray(task.errors) && task.errors.length > 0
              ? h('div', { className: 'at_meta at_err' }, 'errors: ' + task.errors.join(' · '))
              : null,
            toolCalls.length > 0
              ? h(
                  'div',
                  { className: 'at_mono at_meta' },
                  ...toolCalls.map((event, index) =>
                    h(
                      'div',
                      { key: index },
                      new Date(event.at).toLocaleTimeString() +
                        '  ' +
                        String(event.tool) +
                        (event.target ? '  ' + String(event.target).slice(0, 60) : ''),
                    ),
                  ),
                )
              : null,
          )
        }),
      )
    }

    // ── plugin body ────────────────────────────────────────────────────────
    const inject = ['slots']

    function apply(ctx) {
      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.actions',
            id: 'agent-team',
            order: 30,
            label: 'Team',
          },
          TeamButton,
        ),
      )
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'agent-team-panel',
            order: 50,
            label: 'Agent Team',
          },
          TeamPanel,
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
