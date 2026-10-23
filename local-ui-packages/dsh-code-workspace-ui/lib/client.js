// Code workspace — the browser half.
//
// ── Where this lives ─────────────────────────────────────────────────────
// It is a THIRD TAB in the existing `conversation.view` ring, beside Chat and
// Trajectory (`replaceRisk: none`, and a fresh `id` adds a tab rather than
// replacing one). That is the requested "clear workspace toggle": the chat is
// untouched, and switching back is the same control that switched away.
//
// ── Honesty rules this UI follows ─────────────────────────────────────────
//   * Every byte shown comes from `/api/code-workspace/*`, i.e. from the real
//     filesystem through `ctx.fs`. There is no sample data and no placeholder
//     content anywhere in this file.
//   * A failed request renders its error; it never falls back to a plausible
//     looking empty state.
//   * A save that loses a race reports a real conflict and offers the two honest
//     choices (reload, or overwrite deliberately) instead of silently winning.
//   * A file with no captured baseline says "no baseline", never "no changes".
//
// ── Format ───────────────────────────────────────────────────────────────
// Hand-written plain JS in the loader's module format: no bundler, no JSX, no
// TypeScript. `require` resolves the shell's module table (`react`, …).

window.__ModuleLoader__.load({
  id: 'dsh-code-workspace-ui',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore } = React

    // ── styles ─────────────────────────────────────────────────────────────
    const CSS = `
.cw_root{display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden;background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:17px}
.cw_top{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none;min-height:34px}
.cw_proj{font-weight:600;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:30%}
.cw_crumb{color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.cw_spacer{flex:1}
.cw_btn{display:inline-flex;align-items:center;gap:4px;min-height:24px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:0 0;color:var(--dsw-alias-label-secondary);font-size:11px;cursor:pointer;white-space:nowrap}
.cw_btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3)}
.cw_btn:disabled{opacity:.45;cursor:default}
.cw_btnOn{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3);background:var(--dsw-alias-fill-l2)}
.cw_btnPrimary{color:#fff;background:#3f7fd0;border-color:#3f7fd0}
.cw_btnPrimary:hover:not(:disabled){background:#356fba;border-color:#356fba;color:#fff}
.cw_body{flex:1;display:flex;min-height:0;overflow:hidden}
.cw_left{width:248px;flex:none;display:flex;flex-direction:column;border-right:1px solid var(--dsw-alias-border-l2);min-height:0}
.cw_leftHidden{display:none}
.cw_center{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0}
.cw_right{width:330px;flex:none;display:flex;flex-direction:column;border-left:1px solid var(--dsw-alias-border-l2);min-height:0}
.cw_rightHidden{display:none}
.cw_panelHead{display:flex;align-items:center;gap:6px;padding:5px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none;min-height:28px}
.cw_panelTitle{font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);font-weight:600;flex:1}
.cw_scroll{flex:1;overflow:auto;min-height:0;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}
.cw_searchRow{display:flex;gap:4px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none}
.cw_createRow{display:flex;gap:4px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none;align-items:center}
.cw_input{flex:1;min-width:0;box-sizing:border-box;padding:3px 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:5px;background:var(--dsw-alias-fill-l1,rgba(255,255,255,.03));color:var(--dsw-alias-label-primary);font-size:11px;font-family:var(--dsw-font-mono,ui-monospace,monospace)}
.cw_input:focus{outline:none;border-color:#3f7fd0}
.cw_tree{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11.5px;padding:2px 0}
.cw_node{display:flex;align-items:center;gap:5px;padding:0 6px 0 4px;height:22px;cursor:pointer;white-space:nowrap;border-radius:5px;margin:0 4px;box-sizing:border-box}
.cw_node:hover{background:var(--dsw-alias-fill-l2)}
.cw_nodeActive{background:var(--dsw-alias-fill-l2);color:var(--dsw-alias-label-primary)}
.cw_caret{width:12px;flex:none;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);transition:transform .12s ease}
.cw_caretOpen{transform:rotate(90deg)}
.cw_fname{overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}
.cw_dirName{color:var(--dsw-alias-label-primary);font-weight:500}
.cw_folder{flex:none;display:inline-flex;color:#d8a13a}
.cw_folderOpen{color:#e0b050}
.cw_fico{flex:none;display:inline-flex;align-items:center;justify-content:center;width:18px;height:14px;border-radius:3px;font-size:8px;font-weight:700;font-family:var(--dsw-font-mono,ui-monospace,monospace);line-height:1;letter-spacing:.02em}
.cw_searchHit{padding:3px 8px;cursor:pointer;border-radius:4px;font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:flex;gap:6px;align-items:center;margin:0 4px}
.cw_searchHit:hover{background:var(--dsw-alias-fill-l2)}
.cw_badge{flex:none;font-size:9px;line-height:13px;padding:0 3px;border-radius:3px;font-weight:600}
.cw_badgeM{color:#c08a2e;background:rgba(192,138,46,.16)}
.cw_badgeA{color:#2f9e6f;background:rgba(47,158,111,.16)}
.cw_badgeD{color:#c0453b;background:rgba(192,69,59,.16)}
.cw_badgeU{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-fill-l2)}
.cw_lock{flex:none;color:var(--dsw-alias-label-tertiary);font-size:9px}
.cw_tabs{display:flex;align-items:stretch;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none;overflow-x:auto;min-height:30px;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2)}
.cw_tab{display:flex;align-items:center;gap:5px;padding:4px 8px;border-right:1px solid var(--dsw-alias-border-l2);cursor:pointer;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-secondary);font-family:var(--dsw-font-mono,ui-monospace,monospace)}
.cw_tab:hover{background:var(--dsw-alias-fill-l2)}
.cw_tabActive{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-fill-l2);box-shadow:inset 0 -2px 0 #3f7fd0}
.cw_tabX{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1;padding:0 2px;border:0;background:0 0;cursor:pointer}
.cw_tabX:hover{color:var(--dsw-alias-label-primary)}
.cw_dot{width:5px;height:5px;border-radius:50%;background:#c08a2e;flex:none}
.cw_editor{flex:1;display:flex;flex-direction:column;min-height:0;position:relative}
.cw_codeWrap{flex:1;overflow:auto;min-height:0;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2)}
.cw_code{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:12px;line-height:18px;min-width:max-content}
.cw_line{display:flex;align-items:flex-start}
.cw_line:hover{background:var(--dsw-alias-fill-l1,rgba(255,255,255,.02))}
.cw_ln{flex:none;width:46px;text-align:right;padding-right:10px;color:var(--dsw-alias-label-tertiary);user-select:none;font-variant-numeric:tabular-nums;opacity:.75}
.cw_src{flex:1;white-space:pre;padding-right:12px}
.cw_area{flex:1;width:100%;box-sizing:border-box;padding:8px 10px;border:0;resize:none;background:transparent;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:12px;line-height:18px;outline:none;tab-size:2}
.cw_tkKw{color:#a97bd4}
.cw_tkStr{color:#7fae5a}
.cw_tkNum{color:#d08a4e}
.cw_tkCom{color:var(--dsw-alias-label-tertiary);font-style:italic}
.cw_tkFn{color:#5aa9d6}
.cw_tkTy{color:#c8a35a}
.cw_tkOp{color:var(--dsw-alias-label-secondary)}
.cw_tkAtt{color:#d08a4e}
.cw_empty{display:flex;align-items:center;justify-content:center;flex-direction:column;gap:6px;height:100%;color:var(--dsw-alias-label-tertiary);padding:24px;text-align:center}
.cw_err{color:#c0453b;font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;white-space:pre-wrap;padding:8px 10px}
.cw_warn{color:#c08a2e;font-size:11px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.cw_banner{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l2);background:rgba(192,69,59,.1);color:#c0453b;font-size:11px;flex:none}
.cw_bannerWarn{background:rgba(192,138,46,.1);color:#c08a2e}
.cw_tabRows{display:flex;gap:2px;padding:4px 6px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none}
.cw_chip{padding:2px 8px;border-radius:5px;border:1px solid transparent;background:0 0;color:var(--dsw-alias-label-tertiary);font-size:10px;cursor:pointer;white-space:nowrap}
.cw_chip:hover{color:var(--dsw-alias-label-primary)}
.cw_chipOn{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-fill-l2);border-color:var(--dsw-alias-border-l2)}
.cw_row{padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));display:flex;gap:6px;align-items:flex-start}
.cw_rowCol{flex-direction:column;gap:4px}
.cw_row:hover{background:var(--dsw-alias-fill-l1,rgba(255,255,255,.02))}
.cw_mono{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;white-space:pre-wrap;word-break:break-word}
.cw_meta{color:var(--dsw-alias-label-tertiary);font-size:10px}
.cw_ok{color:#2f9e6f}
.cw_fail{color:#c0453b}
.cw_run{color:#3f7fd0}
.cw_pill{flex:none;font-size:9px;line-height:14px;padding:0 5px;border-radius:999px;border:1px solid currentColor}
.cw_pre{margin:0;padding:6px 8px;background:var(--dsw-alias-fill-l1,rgba(255,255,255,.03));border-radius:5px;font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:10px;line-height:15px;white-space:pre-wrap;max-height:220px;overflow:auto;color:var(--dsw-alias-label-secondary)}
.cw_diffWrap{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;line-height:16px}
.cw_diffRow{display:flex;white-space:pre}
.cw_diffNum{flex:none;width:34px;text-align:right;padding-right:6px;color:var(--dsw-alias-label-tertiary);user-select:none;opacity:.7}
.cw_diffSign{flex:none;width:10px;text-align:center;user-select:none}
.cw_diffText{flex:1;padding-right:8px;white-space:pre-wrap;word-break:break-word}
.cw_add{background:rgba(47,158,111,.13)}
.cw_add .cw_diffSign{color:#2f9e6f}
.cw_del{background:rgba(192,69,59,.13)}
.cw_del .cw_diffSign{color:#c0453b}
.cw_split{display:flex;width:100%}
.cw_splitHalf{width:50%;min-width:0;display:flex;white-space:pre}
.cw_splitHalf+.cw_splitHalf{border-left:1px solid var(--dsw-alias-border-l2)}
.cw_hunkHead{padding:2px 8px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-fill-l1,rgba(255,255,255,.03));font-size:10px}
.cw_bottom{flex:none;border-top:1px solid var(--dsw-alias-border-l2);display:flex;flex-direction:column;min-height:0;max-height:38%}
.cw_bottomHead{display:flex;align-items:center;gap:8px;padding:4px 10px;cursor:pointer;min-height:26px;white-space:nowrap}
.cw_bottomHead:hover{background:var(--dsw-alias-fill-l2)}
.cw_bottomBody{overflow:auto;min-height:0;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2)}
.cw_cmdRow{display:flex;align-items:center;gap:6px;padding:3px 10px;cursor:pointer;border-bottom:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px}
.cw_cmdRow:hover{background:var(--dsw-alias-fill-l2)}
.cw_cmdText{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cw_dotOk{width:6px;height:6px;border-radius:50%;background:#2f9e6f;flex:none}
.cw_dotFail{width:6px;height:6px;border-radius:50%;background:#c0453b;flex:none}
.cw_dotRun{width:6px;height:6px;border-radius:50%;background:#3f7fd0;flex:none}
.cw_res{padding:2px 6px;cursor:pointer;border-radius:4px;font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cw_res:hover{background:var(--dsw-alias-fill-l2)}
.cw_sec{padding:6px 8px;display:flex;flex-direction:column;gap:5px}
.cw_secTitle{font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);font-weight:600}
@media (max-width:1180px){.cw_right{width:280px}}
@media (max-width:980px){.cw_right{display:none}.cw_left{width:200px}}
@media (max-width:720px){.cw_left{display:none}}
`

    const STYLE_ID = 'dsh-code-workspace-ui/workspace.css'
    if (typeof document !== 'undefined') {
      if (document.querySelector('style[data-plugin-css=' + JSON.stringify(STYLE_ID) + ']') === null) {
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-code-workspace-ui'
        tag.dataset.pluginCss = STYLE_ID
        tag.textContent = CSS
        document.head.appendChild(tag)
      }
    }

    // ── syntax highlighting ────────────────────────────────────────────────
    //
    // A small hand-written scanner rather than a highlighting dependency: the
    // bundle may not add packages, and this only has to make source readable, not
    // to be a parser. It is deliberately conservative — anything it does not
    // recognise falls through as plain text, which degrades to "uncoloured but
    // correct" instead of "mangled".

    const KEYWORDS = new Set([
      'await', 'async', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
      'delete', 'do', 'else', 'enum', 'export', 'extends', 'finally', 'for', 'from', 'function', 'get',
      'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'of', 'return', 'set',
      'static', 'super', 'switch', 'this', 'throw', 'try', 'type', 'typeof', 'var', 'void', 'while',
      'with', 'yield', 'true', 'false', 'null', 'undefined', 'as', 'declare', 'readonly', 'public',
      'private', 'protected', 'abstract', 'satisfies', 'override',
      'def', 'elif', 'except', 'lambda', 'pass', 'raise', 'global', 'nonlocal', 'assert', 'del',
      'None', 'True', 'False', 'and', 'or', 'not', 'is', 'print',
      'fn', 'mut', 'impl', 'pub', 'use', 'struct', 'trait', 'match', 'loop', 'where', 'crate', 'mod',
      'package', 'func', 'defer', 'go', 'chan', 'range', 'select', 'var', 'fallthrough',
      'SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'TABLE', 'JOIN', 'GROUP', 'ORDER',
      'LIMIT', 'VALUES', 'INTO', 'SET', 'AND', 'OR', 'NOT', 'NULL', 'PRIMARY', 'KEY', 'INDEX',
    ])

    const SPECS = {
      javascript: { line: '//', block: ['/*', '*/'], quotes: '"\'`', hashComment: false },
      typescript: { line: '//', block: ['/*', '*/'], quotes: '"\'`', hashComment: false },
      json: { line: '//', block: ['/*', '*/'], quotes: '"', hashComment: false },
      css: { line: null, block: ['/*', '*/'], quotes: '"\'', hashComment: false },
      html: { line: null, block: ['<!--', '-->'], quotes: '"\'', hashComment: false },
      python: { line: '#', block: null, quotes: '"\'', hashComment: true },
      shell: { line: '#', block: null, quotes: '"\'', hashComment: true },
      powershell: { line: '#', block: ['<#', '#>'], quotes: '"\'', hashComment: true },
      yaml: { line: '#', block: null, quotes: '"\'', hashComment: true },
      toml: { line: '#', block: null, quotes: '"\'', hashComment: true },
      sql: { line: '--', block: ['/*', '*/'], quotes: '\'"', hashComment: false },
      markdown: null,
      text: null,
    }

    /**
     * Tokenise one line, carrying block-comment state across lines.
     * @param {string} line
     * @param {object} spec
     * @param {{ inBlock: boolean }} state
     * @returns {{ tokens: { t: string, k: string }[], state: { inBlock: boolean } }}
     */
    function scanLine(line, spec, state) {
      const tokens = []
      if (spec === null) {
        // Markdown and plain text: only structural accents, no code grammar.
        if (/^\s*#{1,6}\s/.test(line)) return { tokens: [{ t: line, k: 'tkKw' }], state }
        if (/^\s*```/.test(line)) return { tokens: [{ t: line, k: 'tkCom' }], state }
        if (/^\s*[-*+]\s/.test(line)) return { tokens: [{ t: line, k: 'tkOp' }], state }
        return { tokens: [{ t: line, k: '' }], state }
      }
      let index = 0
      const push = (t, k) => {
        if (t.length > 0) tokens.push({ t, k })
      }
      while (index < line.length) {
        const rest = line.slice(index)
        if (state.inBlock) {
          const end = spec.block === null ? -1 : rest.indexOf(spec.block[1])
          if (end === -1) {
            push(rest, 'tkCom')
            index = line.length
            continue
          }
          push(rest.slice(0, end + spec.block[1].length), 'tkCom')
          index += end + spec.block[1].length
          state.inBlock = false
          continue
        }
        if (spec.block !== null && rest.startsWith(spec.block[0])) {
          push(spec.block[0], 'tkCom')
          index += spec.block[0].length
          state.inBlock = true
          continue
        }
        if (spec.line !== null && rest.startsWith(spec.line)) {
          push(rest, 'tkCom')
          index = line.length
          continue
        }
        const first = rest[0]
        if (spec.quotes.includes(first)) {
          let cursor = 1
          while (cursor < rest.length) {
            if (rest[cursor] === '\\') {
              cursor += 2
              continue
            }
            if (rest[cursor] === first) {
              cursor += 1
              break
            }
            cursor += 1
          }
          const text = rest.slice(0, cursor)
          // A one-word payload after a backtick reads as inline code, not a string.
          push(text, 'tkStr')
          index += text.length
          continue
        }
        if (/[0-9]/.test(first)) {
          const match = /^[0-9][0-9_]*(\.[0-9]+)?([eE][+-]?[0-9]+)?[a-zA-Z%]*/.exec(rest)
          const text = match === null ? first : match[0]
          push(text, 'tkNum')
          index += text.length
          continue
        }
        if (/[A-Za-z_$@#-]/.test(first)) {
          const match = /^[A-Za-z_$@#-][A-Za-z0-9_$@#.-]*/i.exec(rest)
          const text = match === null ? first : match[0]
          const after = rest.slice(text.length)
          let kind = ''
          if (KEYWORDS.has(text)) kind = 'tkKw'
          else if (/^\s*\(/.test(after)) kind = 'tkFn'
          else if (/^[A-Z]/.test(text) && text.length > 1) kind = 'tkTy'
          push(text, kind)
          index += text.length
          continue
        }
        push(first, 'tkOp')
        index += 1
      }
      if (tokens.length === 0) tokens.push({ t: line, k: '' })
      return { tokens, state }
    }

    /** Highlight one whole document into per-line token arrays. */
    function highlight(text, language) {
      const spec = SPECS[language] ?? null
      const state = { inBlock: false }
      const lines = String(text).split('\n')
      const out = []
      for (const line of lines) {
        const scanned = scanLine(line, spec, state)
        state.inBlock = scanned.state.inBlock
        out.push(scanned.tokens)
      }
      return out
    }

    // ── store ──────────────────────────────────────────────────────────────
    //
    // One store per session id, held at module scope so switching to Chat and
    // back does not throw away open tabs or unsaved drafts.

    const MAX_RENDER_LINES = 3000
    const stores = new Map()

    function api(path) {
      return '/api/code-workspace/' + path
    }

    async function requestJson(url, init) {
      const response = await fetch(url, init)
      let body
      try {
        body = await response.json()
      } catch {
        throw new Error(`unexpected response (${response.status}) from ${url}`)
      }
      if (!response.ok) {
        const error = new Error(body?.error ?? `request failed: ${response.status}`)
        error.code = body?.code
        error.detail = body?.detail
        error.status = response.status
        throw error
      }
      return body
    }

    function createStore(sessionId) {
      let state = {
        sessionId,
        status: null,
        statusError: null,
        tree: new Map(), // path -> { entries, loading, error, expanded, loaded }
        open: [], // buffers
        active: null,
        rightTab: 'activity',
        diffMode: 'unified',
        diff: null,
        diffError: null,
        diffLoading: false,
        activity: null,
        events: [],
        bottomOpen: true,
        expandedCommand: null,
        search: { query: '', mode: 'files', results: null, loading: false, error: null },
        creation: null,
        creationError: null,
        leftOpen: true,
        rightOpen: true,
        live: false,
      }
      const listeners = new Set()

      const store = {
        getState: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        set(patch) {
          state = { ...state, ...patch }
          for (const listener of listeners) listener()
        },
        update(fn) {
          // MERGE, do not replace: every caller returns a partial patch
          // (`{ open: … }`, `{ search: … }`). Replacing the returned object
          // wholesale silently dropped every other key — which is exactly how the
          // first search wiped `search` itself and crashed the view on the next
          // render.
          state = { ...state, ...fn(state) }
          for (const listener of listeners) listener()
        },
      }

      let stream = null
      let pollTimer = null
      let disposed = false

      // ── data loading ─────────────────────────────────────────────────────
      const loadStatus = async () => {
        try {
          const status = await requestJson(api('status?sessionId=' + encodeURIComponent(sessionId)))
          if (disposed) return
          store.set({ status, statusError: null })
        } catch (error) {
          if (disposed) return
          store.set({ statusError: error.message })
        }
      }

      const loadTree = async (path, { force = false } = {}) => {
        const existing = state.tree.get(path)
        if (existing !== undefined && existing.loading === true) return
        if (existing !== undefined && existing.loaded === true && force !== true) return
        const nextTree = new Map(state.tree)
        nextTree.set(path, { ...(existing ?? {}), loading: true, error: null })
        store.set({ tree: nextTree })
        try {
          const result = await requestJson(
            api('tree?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(path)),
          )
          if (disposed) return
          const updated = new Map(state.tree)
          updated.set(path, {
            entries: result.entries,
            truncated: result.truncated === true,
            loading: false,
            loaded: true,
            error: null,
            expanded: (updated.get(path)?.expanded ?? path === ''),
          })
          store.set({ tree: updated })
        } catch (error) {
          if (disposed) return
          const failed = new Map(state.tree)
          failed.set(path, { entries: [], loading: false, loaded: true, expanded: false, error: error.message })
          store.set({ tree: failed })
        }
      }

      const loadActivity = async () => {
        try {
          const activity = await requestJson(api('activity?sessionId=' + encodeURIComponent(sessionId)))
          if (disposed) return
          store.set({ activity })
        } catch {
          // Activity is advisory; a failure must not blank the editor.
        }
      }

      const loadDiff = async (path) => {
        store.set({ diffLoading: true, diffError: null })
        try {
          const diff = await requestJson(
            api('diff?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(path)),
          )
          if (disposed) return
          store.set({ diff, diffLoading: false, diffError: null })
        } catch (error) {
          if (disposed) return
          store.set({ diff: null, diffLoading: false, diffError: error.message })
        }
      }

      // ── buffers ──────────────────────────────────────────────────────────
      const findBuffer = (path) => state.open.find((buffer) => buffer.path === path)

      const patchBuffer = (path, patch) => {
        store.update((current) => ({
          open: current.open.map((buffer) => (buffer.path === path ? { ...buffer, ...patch } : buffer)),
        }))
      }

      const openFile = async (path, { activate = true } = {}) => {
        const existing = findBuffer(path)
        if (existing !== undefined) {
          if (activate) {
            store.set({ active: path })
            if (state.rightTab === 'diff') void loadDiff(path)
          }
          return
        }
        const draft = {
          path,
          content: '',
          draft: '',
          version: null,
          language: 'text',
          binary: false,
          tooLarge: false,
          loading: true,
          error: null,
          dirty: false,
          editing: false,
          saving: false,
          conflict: null,
          changedOnDisk: false,
        }
        store.update((current) => ({
          open: [...current.open, draft],
          active: activate ? path : current.active,
        }))
        try {
          const file = await requestJson(
            api('file?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(path)),
          )
          if (disposed) return
          patchBuffer(path, {
            content: file.content,
            draft: file.content,
            version: file.version,
            language: file.language,
            binary: file.binary,
            tooLarge: file.tooLarge,
            size: file.size,
            loading: false,
            error: null,
          })
          if (activate && state.rightTab === 'diff') void loadDiff(path)
        } catch (error) {
          if (disposed) return
          patchBuffer(path, { loading: false, error: error.message })
        }
      }

      const closeFile = (path) => {
        store.update((current) => {
          const open = current.open.filter((buffer) => buffer.path !== path)
          let active = current.active
          if (active === path) active = open.length > 0 ? open[open.length - 1].path : null
          return { open, active }
        })
      }

      const setActive = (path) => {
        store.set({ active: path })
        if (state.rightTab === 'diff') void loadDiff(path)
      }

      const setDraft = (path, text) => {
        const buffer = findBuffer(path)
        if (buffer === undefined) return
        patchBuffer(path, { draft: text, dirty: text !== buffer.content })
      }

      const startEditing = (path) => patchBuffer(path, { editing: true })
      const stopEditing = (path) => {
        const buffer = findBuffer(path)
        if (buffer === undefined) return
        patchBuffer(path, { editing: false, draft: buffer.content, dirty: false })
      }

      const reload = async (path) => {
        try {
          const file = await requestJson(
            api('file?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(path)),
          )
          if (disposed) return
          patchBuffer(path, {
            content: file.content,
            draft: file.content,
            version: file.version,
            language: file.language,
            binary: file.binary,
            tooLarge: file.tooLarge,
            size: file.size,
            dirty: false,
            editing: false,
            conflict: null,
            changedOnDisk: false,
            error: null,
            loading: false,
          })
          if (state.rightTab === 'diff') void loadDiff(path)
          void loadTree(parentOf(path), { force: true })
        } catch (error) {
          if (disposed) return
          patchBuffer(path, { error: error.message })
        }
      }

      /**
       * Save one buffer. `force` deliberately overwrites whatever is on disk,
       * and is only reachable from the conflict banner — the user has to choose.
       */
      const save = async (path, { force = false } = {}) => {
        const buffer = findBuffer(path)
        if (buffer === undefined) return
        patchBuffer(path, { saving: true })
        try {
          const body = {
            sessionId,
            path,
            content: buffer.draft,
            expectedVersion: force ? undefined : buffer.version,
          }
          if (force) {
            // A forced save still has to present a version; read the current one
            // first so the write is a deliberate overwrite of a known state.
            const current = await requestJson(
              api('file?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(path)),
            )
            body.expectedVersion = current.version
          }
          const result = await requestJson(api('file'), {
            method: 'PUT',
            headers: { 'content-type': 'application/json', 'x-code-workspace': '1' },
            body: JSON.stringify(body),
          })
          if (disposed) return
          patchBuffer(path, {
            content: result.file.content,
            draft: result.file.content,
            version: result.file.version,
            language: result.file.language,
            dirty: false,
            saving: false,
            conflict: null,
            changedOnDisk: false,
            editing: false,
            error: null,
          })
          void loadTree(parentOf(path), { force: true })
          void loadStatus()
          if (state.rightTab === 'diff') void loadDiff(path)
        } catch (error) {
          if (disposed) return
          if (error.code === 'stale') {
            patchBuffer(path, { saving: false, conflict: error.message })
          } else {
            patchBuffer(path, { saving: false, error: error.message })
          }
        }
      }

      const search = async () => {
        const query = state.search.query.trim()
        if (query === '') {
          store.update((current) => ({ search: { ...current.search, results: null, error: null } }))
          return
        }
        store.update((current) => ({ search: { ...current.search, loading: true, error: null } }))
        try {
          const results = await requestJson(api('search'), {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-code-workspace': '1' },
            body: JSON.stringify({
              sessionId,
              query,
              mode: state.search.mode,
              caseSensitive: state.search.caseSensitive === true,
            }),
          })
          if (disposed) return
          store.update((current) => ({ search: { ...current.search, results, loading: false } }))
        } catch (error) {
          if (disposed) return
          store.update((current) => ({ search: { ...current.search, loading: false, error: error.message } }))
        }
      }

      /**
       * Start creating a file or folder from the tree header. The inline row
       * appears above the tree; Enter creates, Escape cancels.
       */
      const startCreation = (kind) => {
        store.set({
          creation: { kind: kind === 'directory' ? 'directory' : 'file', name: '' },
          creationError: null,
        })
      }

      const cancelCreation = () => {
        store.set({ creation: null, creationError: null })
      }

      /**
       * Create one file or folder inside the workspace jail.
       *
       * A path may include subfolders (`src/app.py`): the host creates missing
       * parents for a folder and refuses a file whose parent does not exist, so
       * a typo surfaces as a message rather than a silent no-op. An existing
       * file comes back as the same stale/conflict error the editor shows —
       * creation never silently overwrites.
       */
      const createEntry = async (kind, name) => {
        const path = String(name ?? '').trim().replaceAll('\\', '/')
        if (path === '') {
          store.set({ creationError: 'Type a name — a subfolder path like src/app.py is allowed.' })
          return
        }
        try {
          const created = await requestJson(api('create'), {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-code-workspace': '1' },
            body: JSON.stringify({ sessionId, path, kind }),
          })
          if (disposed) return
          store.set({ creation: null, creationError: null })
          // Leave search results so the fresh entry is visible in the tree.
          store.update((current) => ({ search: { ...current.search, results: null } }))
          if (kind === 'file') {
            void loadTree(parentOf(created.path), { force: true })
            void loadTree('', { force: true })
            void openFile(created.path)
          } else {
            const folder = created.path
            void loadTree(folder, { force: true }).then(() => {
              store.update((current) => {
                const tree = new Map(current.tree)
                tree.set(folder, { ...(tree.get(folder) ?? {}), expanded: true })
                return { tree }
              })
            })
          }
        } catch (error) {
          if (disposed) return
          store.set({ creationError: error.message })
        }
      }

      const toggleDirectory = (path) => {
        const entry = state.tree.get(path)
        if (entry === undefined) {
          void loadTree(path)
          const seeded = new Map(state.tree)
          seeded.set(path, { entries: [], loading: true, loaded: false, expanded: true, error: null })
          store.set({ tree: seeded })
          return
        }
        const nextTree = new Map(state.tree)
        nextTree.set(path, { ...entry, expanded: entry.expanded !== true })
        store.set({ tree: nextTree })
        if (entry.loaded !== true) void loadTree(path)
      }

      // ── live updates ─────────────────────────────────────────────────────
      const connect = () => {
        try {
          stream = new EventSource(api('events?sessionId=' + encodeURIComponent(sessionId)))
          stream.onopen = () => { if (!disposed) store.set({ live: true }) }
          stream.onerror = () => { if (!disposed) store.set({ live: false }) }
          stream.onmessage = (message) => {
            if (disposed) return
            let event
            try {
              event = JSON.parse(message.data)
            } catch {
              return
            }
            const events = state.events.concat([event])
            if (events.length > 200) events.splice(0, events.length - 200)
            store.set({ events })
            if (event.type === 'fs-change') {
              // Ignore atomic-write temp siblings (`.<name>.<pid>.<uuid>.tmpdir`,
              // and any `<name>.tmp` inside it) replayed from the event ring:
              // they are deleted before anyone can list them, and refreshing
              // their entry path only produces a 400.
              if (/\.\d+\.[0-9a-f-]{8,}\.tmpdir(\/|$)/i.test(String(event.path))) return
              // Re-read the tree node that contains the change, and refresh the
              // buffer if it is open — unless the user has unsaved edits, in which
              // case flag it instead of clobbering their draft.
              void loadTree(parentOf(event.path), { force: true })
              const buffer = findBuffer(event.path)
              if (buffer !== undefined) {
                if (buffer.dirty === true) patchBuffer(event.path, { changedOnDisk: true })
                else void reload(event.path)
              }
            } else if (event.type === 'activity-start' || event.type === 'activity-end') {
              void loadActivity()
              void loadStatus()
            } else if (event.type === 'file-saved') {
              void loadStatus()
              void loadTree(parentOf(event.path), { force: true })
            }
          }
        } catch {
          if (!disposed) store.set({ live: false })
        }
      }

      const start = () => {
        void loadStatus()
        void loadTree('')
        void loadActivity()
        connect()
        // A slow safety poll: the watcher is the fast path, but a missed event
        // (a write during a watcher hiccup) must not leave the panel stale.
        pollTimer = setInterval(() => {
          if (disposed) return
          void loadActivity()
        }, 5000)
      }

      const dispose = () => {
        disposed = true
        if (pollTimer !== null) clearInterval(pollTimer)
        if (stream !== null) {
          try {
            stream.close()
          } catch {
            // Already closed.
          }
        }
      }

      return {
        ...store,
        start,
        dispose,
        loadTree,
        loadStatus,
        loadActivity,
        loadDiff,
        openFile,
        closeFile,
        setActive,
        setDraft,
        patchBufferQuiet: (path) => patchBuffer(path, { error: null }),
        startEditing,
        stopEditing,
        reload,
        save,
        search,
        startCreation,
        cancelCreation,
        createEntry,
        toggleDirectory,
        findBuffer,
      }
    }

    /** The directory containing a path. */
    function parentOf(path) {
      const index = String(path).lastIndexOf('/')
      return index === -1 ? '' : path.slice(0, index)
    }

    /** Last segment of a path. */
    function baseName(path) {
      const index = String(path).lastIndexOf('/')
      return index === -1 ? path : path.slice(index + 1)
    }

    /** Short relative time for activity rows. */
    function ago(timestamp, now) {
      if (!Number.isFinite(timestamp)) return ''
      const delta = Math.max(0, now - timestamp)
      if (delta < 1000) return 'now'
      if (delta < 60000) return Math.round(delta / 1000) + 's ago'
      if (delta < 3600000) return Math.round(delta / 60000) + 'm ago'
      return Math.round(delta / 3600000) + 'h ago'
    }

    /** Duration in a compact human form. */
    function duration(ms) {
      if (!Number.isFinite(ms) || ms < 0) return '—'
      if (ms < 1000) return Math.round(ms) + 'ms'
      if (ms < 60000) return (ms / 1000).toFixed(1) + 's'
      return Math.floor(ms / 60000) + 'm ' + Math.round((ms % 60000) / 1000) + 's'
    }

    // `unknown` is a real state, not a fallback: the watcher saw the path change
    // but no baseline exists to compare against, so claiming "modified" would be
    // an assertion this UI cannot support.
    const BADGE = {
      added: ['A', 'cw_badgeA'],
      modified: ['M', 'cw_badgeM'],
      deleted: ['D', 'cw_badgeD'],
      unknown: ['?', 'cw_badgeU'],
    }

    // ── components ─────────────────────────────────────────────────────────

    function useStore(store) {
      return useSyncExternalStore(store.subscribe, store.getState, store.getState)
    }

    /**
     * Pin the workspace to the height of the space it is actually given.
     *
     * This view renders inside the conversation's scroll container, which hands
     * its child `flex: 0 1 auto`. So `height: 100%` resolves against a
     * content-sized box, every inner pane grows to its content, and scrolling the
     * code moves the whole conversation instead of the code. Measuring the nearest
     * scrolling ancestor and setting an explicit height is what makes the panes
     * scroll themselves — which is the whole point of an IDE layout.
     *
     * Re-applied on resize and whenever that container changes size (the composer
     * growing is the common trigger).
     */
    function useFillHeight(ref) {
      useEffect(() => {
        const element = ref.current
        if (element === null) return undefined
        let container = element.parentElement
        while (container !== null && container !== document.body) {
          const style = getComputedStyle(container)
          if (style.overflowY === 'auto' || style.overflowY === 'scroll') break
          container = container.parentElement
        }
        const measured = container === null || container === document.body ? null : container
        const apply = () => {
          const rootRect = element.getBoundingClientRect()
          const containerRect = measured === null ? null : measured.getBoundingClientRect()
          let bottom = containerRect === null ? window.innerHeight : containerRect.bottom
          // The chat composer FLOATS OVER the bottom of this area (it is not a
          // sibling that shrinks it), so a full-height workspace would hide its own
          // terminal panel behind the input. Find the composer — the lowest
          // text-entry box outside this view — and stop above it.
          let composerTop = Number.NEGATIVE_INFINITY
          for (const node of document.querySelectorAll('textarea, [contenteditable="true"]')) {
            if (element.contains(node)) continue
            const rect = node.getBoundingClientRect()
            if (rect.height < 8 || rect.top <= rootRect.top + 40) continue
            composerTop = Math.max(composerTop, rect.top)
          }
          if (Number.isFinite(composerTop) && composerTop > rootRect.top) {
            bottom = Math.min(bottom, composerTop - 14)
          }
          const available = Math.max(260, Math.round(bottom - rootRect.top))
          if (Math.abs(rootRect.height - available) > 2) {
            element.style.height = available + 'px'
          }
        }
        apply()
        const observer = new ResizeObserver(apply)
        if (measured !== null) observer.observe(measured)
        window.addEventListener('resize', apply)
        return () => {
          observer.disconnect()
          window.removeEventListener('resize', apply)
        }
      }, [ref])
    }

    function Badge(props) {
      const entry = BADGE[props.status]
      if (entry === undefined) return null
      return h('span', { className: 'cw_badge ' + entry[1], title: props.status }, entry[0])
    }

    /**
     * File-type identity for the explorer.
     *
     * A short coloured abbreviation rather than a downloaded icon font: the bundle
     * may not add dependencies, and a two-letter chip is what makes a tree
     * scannable at a glance without shipping hundreds of kilobytes of SVG. Colour
     * follows the convention each ecosystem already uses, so the cue is learned
     * for free.
     */
    const FILE_KINDS = [
      ['js', 'JS', '#d8b74a'], ['mjs', 'JS', '#d8b74a'], ['cjs', 'JS', '#d8b74a'], ['jsx', 'JS', '#d8b74a'],
      ['ts', 'TS', '#4f8fd8'], ['tsx', 'TS', '#4f8fd8'], ['mts', 'TS', '#4f8fd8'], ['cts', 'TS', '#4f8fd8'],
      ['py', 'PY', '#5b8fd0'], ['pyi', 'PY', '#5b8fd0'],
      ['json', '{}', '#c9a227'], ['jsonc', '{}', '#c9a227'],
      ['md', 'MD', '#8a8f98'], ['markdown', 'MD', '#8a8f98'], ['mdx', 'MD', '#8a8f98'],
      ['css', 'CS', '#4f7fd8'], ['scss', 'SC', '#c6538c'], ['less', 'LE', '#4f7fd8'],
      ['html', '<>', '#e0703c'], ['htm', '<>', '#e0703c'], ['vue', 'VU', '#42b883'], ['svelte', 'SV', '#ff3e00'],
      ['yml', 'YM', '#c05a5a'], ['yaml', 'YM', '#c05a5a'], ['toml', 'TM', '#a86a3c'], ['ini', 'IN', '#a86a3c'],
      ['sql', 'SQ', '#d99a3c'], ['db', 'DB', '#d99a3c'], ['sqlite', 'DB', '#d99a3c'],
      ['sh', 'SH', '#6aa84f'], ['bash', 'SH', '#6aa84f'], ['zsh', 'SH', '#6aa84f'],
      ['ps1', 'PS', '#5b8fd0'], ['psm1', 'PS', '#5b8fd0'], ['bat', 'BA', '#8a8f98'], ['cmd', 'BA', '#8a8f98'],
      ['txt', 'TX', '#8a8f98'], ['log', 'LG', '#8a8f98'], ['csv', 'CS', '#6aa84f'],
      ['lock', 'LK', '#8a8f98'], ['env', 'EN', '#b08a4a'],
      ['png', 'IM', '#42b3a0'], ['jpg', 'IM', '#42b3a0'], ['jpeg', 'IM', '#42b3a0'], ['gif', 'IM', '#42b3a0'],
      ['webp', 'IM', '#42b3a0'], ['ico', 'IM', '#42b3a0'], ['svg', 'SV', '#e0a04a'],
      ['pdf', 'PD', '#c0453b'], ['zip', 'ZP', '#8a8f98'], ['gz', 'ZP', '#8a8f98'],
      ['java', 'JV', '#c07a3c'], ['go', 'GO', '#4fb3c8'], ['rs', 'RS', '#c07a3c'], ['rb', 'RB', '#c0453b'],
      ['php', 'PH', '#7a7fd0'], ['cs', 'C#', '#6aa84f'], ['c', 'C', '#5b8fd0'], ['h', 'H', '#5b8fd0'],
      ['cpp', 'C+', '#5b8fd0'], ['hpp', 'H+', '#5b8fd0'],
    ]
    // NOTE: built from explicit entries, not `new Map(FILE_KINDS)`. A Map over
    // `[ext, label, colour]` triples takes element 1 as the VALUE and silently
    // discards element 2, so `get()` returned the string 'JS' and destructuring it
    // gave label 'J' and colour 'S' — one-letter chips with an invalid CSS colour
    // that the browser then dropped.
    const KIND_BY_EXTENSION = new Map(FILE_KINDS.map((entry) => [entry[0], [entry[1], entry[2]]]))
    const DEFAULT_KIND = ['', '#8a8f98']

    /** The chip for one file name. */
    function FileIcon(props) {
      const name = String(props.name ?? '')
      const dot = name.lastIndexOf('.')
      const extension = dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
      const [label, colour] = KIND_BY_EXTENSION.get(extension) ?? DEFAULT_KIND
      if (label === '') {
        // No known type: a neutral document glyph instead of an empty chip.
        return h(
          'span',
          { className: 'cw_fico', style: { color: colour }, title: extension || 'file' },
          h(
            'svg',
            { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': 'true' },
            h('path', {
              fill: 'currentColor',
              opacity: 0.75,
              d: 'M3 1.5h6L13 5.5v9a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5Zm6 1v3h3',
            }),
          ),
        )
      }
      return h(
        'span',
        {
          className: 'cw_fico',
          style: { color: colour, background: hexAlpha(colour, 0.16), border: `1px solid ${hexAlpha(colour, 0.34)}` },
          title: extension,
        },
        label,
      )
    }

    /** Folder glyph, open or closed, as a real icon rather than a text caret. */
    function FolderIcon(props) {
      const open = props.open === true
      const path = open
        ? 'M1.5 4.2h4.05L6.7 5.7h7.2a.6.6 0 0 1 .58.75l-1.3 6.3a.75.75 0 0 1-.73.6H1.5a.75.75 0 0 1-.73-.93l1.3-6.3A.75.75 0 0 1 2.8 5.7Z'
        : 'M1.5 3.6h4.1l1.3 1.5h7.6a.7.7 0 0 1 .7.7v7.4a.7.7 0 0 1-.7.7h-13a.7.7 0 0 1-.7-.7V4.3a.7.7 0 0 1 .7-.7Z'
      return h(
        'span',
        { className: open ? 'cw_folder cw_folderOpen' : 'cw_folder' },
        h(
          'svg',
          { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true' },
          h('path', { fill: 'currentColor', d: path }),
        ),
      )
    }

    /** Chevron for an expandable directory. */
    function Caret(props) {
      return h(
        'span',
        { className: props.open === true ? 'cw_caret cw_caretOpen' : 'cw_caret' },
        h(
          'svg',
          { viewBox: '0 0 16 16', width: 10, height: 10, 'aria-hidden': 'true' },
          h('path', { fill: 'currentColor', d: 'M6 3.5 11 8l-5 4.5Z' }),
        ),
      )
    }

    /** `#rrggbb` at an alpha, for the icon chip backgrounds. */
    function hexAlpha(hex, alpha) {
      const value = String(hex).replace('#', '')
      const r = parseInt(value.slice(0, 2), 16)
      const g = parseInt(value.slice(2, 4), 16)
      const b = parseInt(value.slice(4, 6), 16)
      return `rgba(${r}, ${g}, ${b}, ${alpha})`
    }

    /** Indentation guides, one per ancestor level. */
    function Indent(props) {
      const guides = []
      for (let level = 0; level < props.depth; level += 1) {
        guides.push(h('span', { key: level, className: 'cw_indent', style: { width: 12 } }))
      }
      return guides.length === 0 ? null : h('span', { style: { display: 'inline-flex', alignSelf: 'stretch' } }, guides)
    }

    function TreeNode(props) {
      const { store, state, entry, depth } = props
      const node = state.tree.get(entry.path)
      const expanded = node?.expanded === true
      const isActive = state.active === entry.path
      if (entry.type === 'directory') {
        return h(
          React.Fragment,
          null,
          h(
            'div',
            {
              className: 'cw_node',
              onClick: () => store.toggleDirectory(entry.path),
              title: entry.path,
              'aria-expanded': expanded === true,
            },
            h(Indent, { depth }),
            h(Caret, { open: expanded === true }),
            h(FolderIcon, { open: expanded === true }),
            h('span', { className: 'cw_fname cw_dirName' }, entry.name),
          ),
          expanded && node !== undefined
            ? node.error !== undefined && node.error !== null
              ? h('div', { className: 'cw_err', style: { paddingLeft: 18 + depth * 12 } }, node.error)
              : node.loading === true && node.loaded !== true
                ? h('div', { className: 'cw_meta', style: { paddingLeft: 34 + depth * 12 } }, 'loading…')
                : (node.entries ?? []).map((child) =>
                    h(TreeNode, { key: child.path, store, state, entry: child, depth: depth + 1 }),
                  )
            : null,
        )
      }
      return h(
        'div',
        {
          className: isActive ? 'cw_node cw_nodeActive' : 'cw_node',
          onClick: () => {
            if (entry.blocked === true) return
            void store.openFile(entry.path)
          },
          title: entry.blocked === true ? entry.blockedReason : entry.path,
        },
        h(Indent, { depth }),
        h('span', { style: { width: 12, flex: 'none' } }),
        entry.blocked === true
          ? h('span', { className: 'cw_folder', title: entry.blockedReason }, '🔒')
          : h(FileIcon, { name: entry.name }),
        h('span', { className: 'cw_fname', style: entry.blocked === true ? { opacity: 0.5 } : undefined }, entry.name),
        h(Badge, { status: entry.status }),
      )
    }

    function FileTree(props) {
      const { store, state } = props
      const root = state.tree.get('')
      if (root === undefined || (root.loading === true && root.loaded !== true)) {
        return h('div', { className: 'cw_empty' }, 'Loading files…')
      }
      if (root.error !== null) return h('div', { className: 'cw_err' }, root.error)
      if ((root.entries ?? []).length === 0) {
        return h('div', { className: 'cw_empty' }, 'This workspace has no visible files.')
      }
      return h(
        'div',
        { className: 'cw_scroll' },
        h(
          'div',
          { className: 'cw_tree' },
          (root.entries ?? []).map((entry) => h(TreeNode, { key: entry.path, store, state, entry, depth: 0 })),
        ),
        root.truncated === true
          ? h('div', { className: 'cw_meta', style: { padding: 8 } }, 'Directory listing truncated.')
          : null,
      )
    }

    /**
     * The inline "new file / new folder" row between the search row and the
     * tree. Deliberately part of the explorer, not a modal: the new entry lands
     * in the workspace and the tree refreshes under it as soon as the host
     * answers (the watcher then keeps it live like any other change).
     */
    function CreateBar(props) {
      const { store, state } = props
      const creation = state.creation
      if (creation === null || creation === undefined) return null
      const isFolder = creation.kind === 'directory'
      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'cw_createRow' },
          h(
            'span',
            {
              className: 'cw_meta',
              style: { flex: 'none' },
              title: isFolder ? 'New folder' : 'New file',
            },
            isFolder ? '📁' : '📄',
          ),
          h('input', {
            className: 'cw_input',
            autoFocus: true,
            placeholder: isFolder ? 'folder path — e.g. src/components' : 'file path — e.g. src/app.py',
            value: creation.name ?? '',
            onChange: (event) =>
              store.set({ creation: { ...creation, name: event.target.value }, creationError: null }),
            onKeyDown: (event) => {
              if (event.key === 'Enter') void store.createEntry(creation.kind, creation.name)
              if (event.key === 'Escape') store.cancelCreation()
            },
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'cw_btn cw_btnPrimary',
              onClick: () => void store.createEntry(creation.kind, creation.name),
            },
            'Create',
          ),
          h('button', { type: 'button', className: 'cw_btn', onClick: () => store.cancelCreation() }, 'Cancel'),
        ),
        state.creationError !== null && state.creationError !== undefined
          ? h('div', { className: 'cw_err' }, String(state.creationError))
          : null,
      )
    }

    function SearchPanel(props) {
      const { store, state } = props
      const results = state.search.results
      return h(
        'div',
        { className: 'cw_scroll' },
        h(
          'div',
          { className: 'cw_tabRows' },
          h(
            'button',
            {
              type: 'button',
              className: state.search.mode === 'files' ? 'cw_chip cw_chipOn' : 'cw_chip',
              onClick: () => store.update((current) => ({ search: { ...current.search, mode: 'files', results: null } })),
            },
            'File names',
          ),
          h(
            'button',
            {
              type: 'button',
              className: state.search.mode === 'text' ? 'cw_chip cw_chipOn' : 'cw_chip',
              onClick: () => store.update((current) => ({ search: { ...current.search, mode: 'text', results: null } })),
            },
            'Contents',
          ),
        ),
        state.search.loading === true ? h('div', { className: 'cw_meta', style: { padding: 8 } }, 'Searching…') : null,
        state.search.error !== null ? h('div', { className: 'cw_err' }, state.search.error) : null,
        results === null
          ? h('div', { className: 'cw_empty' }, 'Type a query and press Enter.')
          : h(
              React.Fragment,
              null,
              h(
                'div',
                { className: 'cw_meta', style: { padding: '6px 8px' } },
                `${results.files.length} filename hit(s), ${results.text.length} line hit(s)` +
                  (results.scanned ? ` · ${results.scanned} file(s) scanned` : '') +
                  (results.truncated === true ? ' · truncated' : ''),
              ),
              (results.files ?? []).map((hit) =>
                h(
                  'div',
                  { key: 'f:' + hit.path, className: 'cw_res', onClick: () => void store.openFile(hit.path), title: hit.path },
                  '▤ ' + hit.path,
                ),
              ),
              (results.text ?? []).map((hit) =>
                h(
                  'div',
                  {
                    key: 't:' + hit.path + ':' + hit.line,
                    className: 'cw_res',
                    onClick: () => void store.openFile(hit.path),
                    title: hit.path + ':' + hit.line,
                  },
                  h('span', { className: 'cw_meta' }, hit.path.split('/').pop() + ':' + hit.line + ' '),
                  h('span', { className: 'cw_mono' }, hit.preview.trim()),
                ),
              ),
            ),
      )
    }

    function CodeView(props) {
      const { text, language } = props
      const lines = useMemo(() => highlight(String(text).slice(0, 1_500_000), language), [text, language])
      const shown = lines.length > MAX_RENDER_LINES ? lines.slice(0, MAX_RENDER_LINES) : lines
      return h(
        'div',
        { className: 'cw_code' },
        shown.map((tokens, index) =>
          h(
            'div',
            { key: index, className: 'cw_line' },
            h('span', { className: 'cw_ln' }, String(index + 1)),
            h(
              'span',
              { className: 'cw_src' },
              tokens.map((token, tokenIndex) =>
                token.k === '' ? token.t : h('span', { key: tokenIndex, className: 'cw_' + token.k }, token.t),
              ),
            ),
          ),
        ),
        lines.length > MAX_RENDER_LINES
          ? h(
              'div',
              { className: 'cw_meta', style: { padding: 8 } },
              `Only the first ${MAX_RENDER_LINES} of ${lines.length} lines are rendered.`,
            )
          : null,
      )
    }

    function EditorPane(props) {
      const { store, state, buffer } = props
      const textarea = useRef(null)
      const onKeyDown = (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
          event.preventDefault()
          void store.save(buffer.path)
        }
        if (event.key === 'Escape') store.stopEditing(buffer.path)
        if (event.key === 'Tab') {
          event.preventDefault()
          const element = event.target
          const start = element.selectionStart
          const value = element.value
          const next = value.slice(0, start) + '  ' + value.slice(element.selectionEnd)
          store.setDraft(buffer.path, next)
          requestAnimationFrame(() => {
            element.selectionStart = start + 2
            element.selectionEnd = start + 2
          })
        }
      }
      useEffect(() => {
        if (buffer.editing === true && textarea.current !== null) textarea.current.focus()
      }, [buffer.editing])

      if (buffer.loading === true) return h('div', { className: 'cw_empty' }, 'Loading ' + buffer.path + '…')
      // Only a buffer that never loaded has nothing to show. A FAILED SAVE still
      // has its draft, so it must keep the editor and report the failure as a
      // banner — replacing the editor with an error throws the user's unsaved
      // work off the screen and makes it look lost.
      const neverLoaded = buffer.error !== null && buffer.content === '' && buffer.binary !== true && buffer.tooLarge !== true
      if (neverLoaded) {
        return h(
          'div',
          { className: 'cw_empty' },
          h('div', { className: 'cw_err' }, buffer.error),
          h(
            'button',
            { type: 'button', className: 'cw_btn', onClick: () => void store.reload(buffer.path) },
            'Try again',
          ),
        )
      }
      if (buffer.binary === true) {
        return h('div', { className: 'cw_empty' }, 'This is a binary file; it is not shown as text.')
      }
      if (buffer.tooLarge === true) {
        return h(
          'div',
          { className: 'cw_empty' },
          `This file is ${buffer.size} bytes, above the ${state.status?.limits?.maxFileBytes ?? 'configured'} byte display limit.`,
        )
      }
      return h(
        'div',
        { className: 'cw_editor' },
        buffer.error !== null
          ? h(
              'div',
              { className: 'cw_banner' },
              h('span', { style: { flex: 1 } }, buffer.error),
              h(
                'button',
                { type: 'button', className: 'cw_btn', onClick: () => store.patchBufferQuiet(buffer.path) },
                'Dismiss',
              ),
            )
          : null,
        buffer.changedOnDisk === true
          ? h(
              'div',
              { className: 'cw_banner cw_bannerWarn' },
              h('span', { style: { flex: 1 } }, 'This file changed on disk while you had unsaved edits.'),
              h('button', { type: 'button', className: 'cw_btn', onClick: () => void store.reload(buffer.path) }, 'Load theirs'),
            )
          : null,
        buffer.conflict !== null
          ? h(
              'div',
              { className: 'cw_banner' },
              h('span', { style: { flex: 1 } }, buffer.conflict),
              h(
                'button',
                { type: 'button', className: 'cw_btn', onClick: () => void store.reload(buffer.path) },
                'Reload (discard mine)',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'cw_btn cw_btnPrimary',
                  onClick: () => void store.save(buffer.path, { force: true }),
                },
                'Overwrite theirs',
              ),
            )
          : null,
        buffer.editing === true
          ? h('textarea', {
              ref: textarea,
              className: 'cw_area',
              spellCheck: false,
              value: buffer.draft,
              onChange: (event) => store.setDraft(buffer.path, event.target.value),
              onKeyDown,
            })
          : h('div', { className: 'cw_codeWrap' }, h(CodeView, { text: buffer.content, language: buffer.language })),
      )
    }

    function DiffRow(props) {
      const { row } = props
      const className =
        'cw_diffRow' + (row.kind === 'add' ? ' cw_add' : row.kind === 'del' ? ' cw_del' : '')
      const sign = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '
      return h(
        'div',
        { className },
        h('span', { className: 'cw_diffNum' }, row.oldLine === null ? '' : String(row.oldLine)),
        h('span', { className: 'cw_diffNum' }, row.newLine === null ? '' : String(row.newLine)),
        h('span', { className: 'cw_diffSign' }, sign),
        h('span', { className: 'cw_diffText' }, row.text),
      )
    }

    function DiffView(props) {
      const { state, store, buffer } = props
      if (buffer === undefined) return h('div', { className: 'cw_empty' }, 'Open a file to see its changes.')
      if (state.diffLoading === true) return h('div', { className: 'cw_empty' }, 'Computing diff…')
      if (state.diffError !== null) return h('div', { className: 'cw_err' }, state.diffError)
      const diff = state.diff
      if (diff === null || diff.path !== buffer.path) {
        return h(
          'div',
          { className: 'cw_empty' },
          h(
            'button',
            { type: 'button', className: 'cw_btn', onClick: () => void store.loadDiff(buffer.path) },
            'Show diff for ' + baseName(buffer.path),
          ),
        )
      }
      if (diff.available === false) {
        return h(
          'div',
          { className: 'cw_sec' },
          h('div', { className: 'cw_secTitle' }, 'No diff available'),
          h('div', { className: 'cw_meta' }, diff.reason ?? 'no baseline was captured for this file'),
          h(
            'div',
            { className: 'cw_meta' },
            'A baseline is captured the first time this workspace reads the file, or just before an agent tool changes it. Open the file, let the agent edit it, and the diff becomes available.',
          ),
        )
      }
      if (diff.deleted === true) {
        return h(
          'div',
          { className: 'cw_sec' },
          h('div', { className: 'cw_secTitle' }, 'Deleted'),
          h('div', { className: 'cw_meta' }, diff.reason ?? 'the file no longer exists on disk'),
        )
      }
      const split = state.diffMode === 'split'
      return h(
        'div',
        { className: 'cw_scroll' },
        h(
          'div',
          { className: 'cw_sec', style: { paddingBottom: 2 } },
          h(
            'div',
            { className: 'cw_meta' },
            (diff.identical === true
              ? 'No changes since the baseline was captured.'
              : `+${diff.stats.added} −${diff.stats.removed} across ${diff.stats.hunks} hunk(s)`) +
              (diff.coarse === true ? ' · coarse diff (file too large for a minimal one)' : '') +
              (diff.truncated === true ? ' · truncated' : ''),
          ),
        ),
        h(
          'div',
          { className: 'cw_diffWrap' },
          (diff.hunks ?? []).map((hunk, hunkIndex) =>
            h(
              'div',
              { key: hunkIndex },
              h(
                'div',
                { className: 'cw_hunkHead' },
                `@@ −${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
              ),
              hunk.rows.map((row, rowIndex) =>
                split
                  ? h(
                      'div',
                      {
                        key: rowIndex,
                        className: 'cw_split' + (row.kind === 'add' ? ' cw_add' : row.kind === 'del' ? ' cw_del' : ''),
                      },
                      h(
                        'span',
                        { className: 'cw_splitHalf' },
                        h('span', { className: 'cw_diffNum' }, row.oldLine === null ? '' : String(row.oldLine)),
                        h(
                          'span',
                          { className: 'cw_diffText' },
                          row.kind === 'add' ? '' : row.text,
                        ),
                      ),
                      h(
                        'span',
                        { className: 'cw_splitHalf' },
                        h('span', { className: 'cw_diffNum' }, row.newLine === null ? '' : String(row.newLine)),
                        h(
                          'span',
                          { className: 'cw_diffText' },
                          row.kind === 'del' ? '' : row.text,
                        ),
                      ),
                    )
                  : h(DiffRow, { key: rowIndex, row }),
              ),
            ),
          ),
          diff.identical === true ? h('div', { className: 'cw_meta', style: { padding: 10 } }, 'Identical.') : null,
        ),
      )
    }

    function ActivityPanel(props) {
      const { state, now } = props
      const activity = state.activity
      const current = activity?.current ?? null
      const running = activity?.running ?? []
      // The agent also edits files outside this workspace (its own plugins, for
      // one). A workspace view reports the workspace, so absolute paths that do
      // not sit under the root are filtered out rather than listed as if they
      // were project files.
      const rootPrefix = String(state.status?.root ?? '').replace(/\/+$/, '') + '/'
      const inWorkspace = (path) => {
        const value = String(path)
        if (value.startsWith(rootPrefix)) return true
        return !/^([A-Za-z]:[\\/]|\/)/.test(value)
      }
      const files = (activity?.files ?? []).filter((file) => inWorkspace(file.path))
      const changes = (state.status?.changes ?? []).filter((change) => inWorkspace(change.path))
      return h(
        'div',
        { className: 'cw_scroll' },
        h(
          'div',
          { className: 'cw_sec' },
          h('div', { className: 'cw_secTitle' }, 'Agent activity'),
          h(
            'div',
            { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            current === null
              ? h('span', { className: 'cw_dotOk' })
              : h('span', { className: 'cw_dotRun' }),
            h('span', { className: 'cw_mono' }, current === null ? 'idle' : String(current.verb)),
          ),
          current !== null && current.target !== null
            ? h('div', { className: 'cw_meta cw_mono' }, String(current.target))
            : null,
          current !== null && current.command !== null
            ? h('pre', { className: 'cw_pre' }, String(current.command))
            : null,
          current !== null
            ? h('div', { className: 'cw_meta' }, 'started ' + ago(current.startedAt, now))
            : null,
          running.length > 1
            ? h('div', { className: 'cw_meta' }, `${running.length} tool calls in flight`)
            : null,
        ),
        h(
          'div',
          { className: 'cw_sec' },
          h('div', { className: 'cw_secTitle' }, 'Files the agent touched'),
          files.length === 0
            ? h('div', { className: 'cw_meta' }, 'None yet.')
            : files.slice(0, 14).map((file) =>
                h(
                  'div',
                  { key: file.path, className: 'cw_res', title: file.path },
                  (file.operation === 'write' ? '✎ ' : '▤ ') + file.path,
                ),
              ),
        ),
        h(
          'div',
          { className: 'cw_sec' },
          h('div', { className: 'cw_secTitle' }, `Changed in this task (${changes.length})`),
          changes.length === 0
            ? h('div', { className: 'cw_meta' }, 'No changes observed yet.')
            : changes.map((change) =>
                h(
                  'div',
                  {
                    key: change.path,
                    className: 'cw_res',
                    onClick: () => {
                      const store = props.store
                      void store.openFile(change.path)
                    },
                    title: change.path,
                  },
                  h(Badge, { status: change.status }),
                  ' ' + change.path + (change.agent === true ? '  (agent)' : change.human === true ? '  (you)' : ''),
                ),
              ),
        ),
        h(
          'div',
          { className: 'cw_sec' },
          h('div', { className: 'cw_secTitle' }, 'Workspace'),
          h('div', { className: 'cw_meta cw_mono' }, state.status?.root ?? '—'),
          h(
            'div',
            { className: 'cw_meta' },
            state.status?.watching === true ? 'live file watching on' : 'file watching unavailable — use Refresh',
          ),
          h(
            'div',
            { className: 'cw_meta' },
            state.status?.diffSource === 'baseline'
              ? 'diffs are baseline-based (no git in this workspace)'
              : 'diffs from ' + String(state.status?.diffSource ?? 'unknown'),
          ),
        ),
      )
    }

    function OutputPanel(props) {
      const { state, store } = props
      const running = state.activity?.running ?? []
      const commands = state.activity?.commands ?? []
      return h(
        'div',
        { className: 'cw_scroll' },
        running.length > 0
          ? h(
              'div',
              { className: 'cw_sec' },
              h('div', { className: 'cw_secTitle' }, 'Running now'),
              running.map((entry) =>
                h(
                  'div',
                  { key: entry.callId, className: 'cw_row' },
                  h('span', { className: 'cw_dotRun' }),
                  h('span', { className: 'cw_mono', style: { flex: 1 } }, entry.command ?? entry.verb),
                ),
              ),
              h(
                'div',
                { className: 'cw_meta' },
                'Output appears when the command finishes — the harness reports a command result once, at completion.',
              ),
            )
          : null,
        h(
          'div',
          { className: 'cw_sec' },
          h('div', { className: 'cw_secTitle' }, `Finished commands (${commands.length})`),
          commands.length === 0
            ? h('div', { className: 'cw_meta' }, 'No command has finished in this session yet.')
            : commands.map((entry) =>
                h(
                  'div',
                  { key: entry.callId, className: 'cw_row cw_rowCol' },
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, alignItems: 'center', width: '100%' } },
                    h('span', { className: entry.status === 'passed' ? 'cw_dotOk' : 'cw_dotFail' }),
                    h('span', { className: 'cw_mono', style: { flex: 1 } }, entry.command),
                  ),
                  h(
                    'div',
                    { className: 'cw_meta' },
                    `${entry.kind} · ${entry.status}` +
                      (entry.exitCode === null ? '' : ` · exit ${entry.exitCode}`) +
                      ` · ${duration(entry.durationMs)}` +
                      (entry.truncated === true ? ' · output truncated' : ''),
                  ),
                  entry.output
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'cw_chip',
                          onClick: () =>
                            store.set({
                              expandedCommand: state.expandedCommand === entry.callId ? null : entry.callId,
                            }),
                        },
                        state.expandedCommand === entry.callId ? 'Hide output' : 'Show output',
                      )
                    : null,
                  state.expandedCommand === entry.callId
                    ? h('pre', { className: 'cw_pre' }, entry.output || '(no output)')
                    : null,
                ),
              ),
        ),
      )
    }

    function BottomPanel(props) {
      const { state, store } = props
      const commands = state.activity?.commands ?? []
      const running = state.activity?.running ?? []
      const failed = commands.filter((entry) => entry.status === 'failed').length
      return h(
        'div',
        { className: 'cw_bottom', style: state.bottomOpen === true ? undefined : { maxHeight: 'none' } },
        h(
          'div',
          { className: 'cw_bottomHead', onClick: () => store.set({ bottomOpen: state.bottomOpen !== true }) },
          h('span', { className: 'cw_meta' }, state.bottomOpen === true ? '▾' : '▸'),
          h('span', { style: { fontWeight: 600 } }, 'Terminal & tests'),
          running.length > 0 ? h('span', { className: 'cw_meta cw_run' }, `${running.length} running`) : null,
          h('span', { className: 'cw_meta' }, `${commands.length} finished`),
          failed > 0 ? h('span', { className: 'cw_meta cw_fail' }, `${failed} failed`) : null,
          h('span', { className: 'cw_spacer' }),
        ),
        state.bottomOpen === true
          ? h(
              'div',
              { className: 'cw_bottomBody' },
              running.length === 0 && commands.length === 0
                ? h('div', { className: 'cw_meta', style: { padding: 10 } }, 'No commands have run in this session yet.')
                : h(
                    React.Fragment,
                    null,
                    running.map((entry) =>
                      h(
                        'div',
                        { key: entry.callId, className: 'cw_cmdRow' },
                        h('span', { className: 'cw_dotRun' }),
                        h('span', { className: 'cw_cmdText' }, entry.command ?? entry.verb),
                        h('span', { className: 'cw_meta' }, 'running'),
                      ),
                    ),
                    commands.map((entry) =>
                      h(
                        React.Fragment,
                        { key: entry.callId },
                        h(
                          'div',
                          {
                            className: 'cw_cmdRow',
                            onClick: () =>
                              store.set({
                                expandedCommand: state.expandedCommand === entry.callId ? null : entry.callId,
                              }),
                          },
                          h('span', { className: entry.status === 'passed' ? 'cw_dotOk' : 'cw_dotFail' }),
                          h('span', { className: 'cw_cmdText', title: entry.command }, entry.command),
                          h('span', { className: 'cw_meta' }, entry.kind),
                          h(
                            'span',
                            { className: 'cw_meta' },
                            (entry.exitCode === null ? '' : 'exit ' + entry.exitCode + ' · ') + duration(entry.durationMs),
                          ),
                        ),
                        state.expandedCommand === entry.callId
                          ? h('pre', { className: 'cw_pre', style: { margin: '0 10px 6px' } }, entry.output || '(no output)')
                          : null,
                      ),
                    ),
                  ),
            )
          : null,
      )
    }

    function WorkspaceView(props) {
      const sessionId = String(props.sessionId ?? '')
      const store = useMemo(() => {
        let existing = stores.get(sessionId)
        if (existing === undefined) {
          existing = createStore(sessionId)
          stores.set(sessionId, existing)
        }
        return existing
      }, [sessionId])
      const state = useStore(store)
      const [now, setNow] = useState(Date.now())
      const rootRef = useRef(null)
      useFillHeight(rootRef)

      useEffect(() => {
        store.start()
        const ticker = setInterval(() => setNow(Date.now()), 1000)
        return () => {
          clearInterval(ticker)
          store.dispose()
        }
      }, [store])

      const buffer = state.active === null ? undefined : store.findBuffer(state.active)
      const dirty = buffer !== undefined && buffer.dirty === true

      const onSearchKey = (event) => {
        if (event.key === 'Enter') void store.search()
      }

      return h(
        'div',
        { className: 'cw_root', ref: rootRef },
        // ── top bar ──
        h(
          'div',
          { className: 'cw_top' },
          h(
            'button',
            {
              type: 'button',
              className: state.leftOpen === true ? 'cw_btn cw_btnOn' : 'cw_btn',
              title: 'Toggle the file tree',
              onClick: () => store.set({ leftOpen: state.leftOpen !== true }),
            },
            '▤',
          ),
          h('span', { className: 'cw_proj', title: state.status?.root ?? '' }, state.status?.name ?? 'workspace'),
          h('span', { className: 'cw_crumb' }, state.active ?? 'no file open'),
          h(
            'span',
            { className: 'cw_meta', title: state.status?.activity?.verb ?? 'idle' },
            state.status?.activity ? String(state.status.activity.verb) : 'idle',
          ),
          h('span', { className: 'cw_spacer' }),
          buffer !== undefined && buffer.editing !== true && buffer.error === null
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'cw_btn',
                  onClick: () => store.startEditing(buffer.path),
                  disabled: buffer.binary === true || buffer.tooLarge === true,
                },
                'Edit',
              )
            : null,
          dirty
            ? h(
                React.Fragment,
                null,
                h(
                  'button',
                  { type: 'button', className: 'cw_btn cw_btnPrimary', onClick: () => void store.save(buffer.path), disabled: buffer.saving === true },
                  buffer.saving === true ? 'Saving…' : 'Save',
                ),
                h('button', { type: 'button', className: 'cw_btn', onClick: () => store.stopEditing(buffer.path) }, 'Cancel'),
              )
            : null,
          h(
            'button',
            { type: 'button', className: 'cw_btn', onClick: () => void store.reload(state.active), disabled: buffer === undefined },
            'Reload',
          ),
          h(
            'button',
            {
              type: 'button',
              className: state.rightOpen === true ? 'cw_btn cw_btnOn' : 'cw_btn',
              title: 'Toggle the right panel',
              onClick: () => store.set({ rightOpen: state.rightOpen !== true }),
            },
            '▥',
          ),
          state.live === true
            ? h('span', { className: 'cw_dotOk', title: 'live file watching connected' })
            : h('span', { className: 'cw_dotRun', title: 'live updates unavailable' }),
        ),
        state.statusError !== null ? h('div', { className: 'cw_warn' }, state.statusError) : null,

        // ── three columns ──
        h(
          'div',
          { className: 'cw_body' },
          h(
            'div',
            { className: state.leftOpen === true ? 'cw_left' : 'cw_left cw_leftHidden' },
            h(
              'div',
              { className: 'cw_searchRow' },
              h('input', {
                className: 'cw_input',
                placeholder: state.search.mode === 'files' ? 'Find file…' : 'Find in files…',
                value: state.search.query,
                onChange: (event) =>
                  store.update((current) => ({ search: { ...current.search, query: event.target.value } })),
                onKeyDown: onSearchKey,
              }),
              h('button', { type: 'button', className: 'cw_btn', onClick: () => void store.search() }, 'Go'),
              h('button', { type: 'button', className: 'cw_btn', title: 'New file', onClick: () => store.startCreation('file') }, '+ file'),
              h('button', { type: 'button', className: 'cw_btn', title: 'New folder', onClick: () => store.startCreation('directory') }, '+ folder'),
            ),
            h(CreateBar, { store, state }),
            state.search.results === null ? h(FileTree, { store, state }) : h(SearchPanel, { store, state }),
          ),
          h(
            'div',
            { className: 'cw_center' },
            h(
              'div',
              { className: 'cw_tabs' },
              state.open.length === 0
                ? h('div', { className: 'cw_meta', style: { padding: '6px 10px' } }, 'No files open')
                : state.open.map((entry) =>
                    h(
                      'div',
                      {
                        key: entry.path,
                        className: entry.path === state.active ? 'cw_tab cw_tabActive' : 'cw_tab',
                        onClick: () => store.setActive(entry.path),
                        title: entry.path,
                      },
                      entry.dirty === true ? h('span', { className: 'cw_dot' }) : null,
                      baseName(entry.path),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'cw_tabX',
                          onClick: (event) => {
                            event.stopPropagation()
                            store.closeFile(entry.path)
                          },
                          title: 'Close',
                        },
                        '×',
                      ),
                    ),
                  ),
            ),
            buffer === undefined
              ? h(
                  'div',
                  { className: 'cw_empty' },
                  h('div', null, 'Pick a file from the tree to inspect it.'),
                  h('div', { className: 'cw_meta' }, 'Files change live as the agent works; the diff is captured from the first read.'),
                )
              : h(EditorPane, { store, state, buffer }),
            h(BottomPanel, { store, state }),
          ),
          h(
            'div',
            { className: state.rightOpen === true ? 'cw_right' : 'cw_right cw_rightHidden' },
            h(
              'div',
              { className: 'cw_tabRows' },
              h(
                'button',
                {
                  type: 'button',
                  className: state.rightTab === 'activity' ? 'cw_chip cw_chipOn' : 'cw_chip',
                  onClick: () => store.set({ rightTab: 'activity' }),
                },
                'Activity',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: state.rightTab === 'diff' ? 'cw_chip cw_chipOn' : 'cw_chip',
                  onClick: () => {
                    store.set({ rightTab: 'diff' })
                    if (state.active !== null) void store.loadDiff(state.active)
                  },
                },
                'Diff',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: state.rightTab === 'output' ? 'cw_chip cw_chipOn' : 'cw_chip',
                  onClick: () => store.set({ rightTab: 'output' }),
                },
                'Output',
              ),
              state.rightTab === 'diff'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'cw_chip',
                      style: { marginLeft: 'auto' },
                      onClick: () => store.set({ diffMode: state.diffMode === 'split' ? 'unified' : 'split' }),
                    },
                    state.diffMode === 'split' ? 'Split' : 'Unified',
                  )
                : null,
            ),
            state.rightTab === 'activity'
              ? h(ActivityPanel, { state, store, now })
              : state.rightTab === 'diff'
                ? h(DiffView, { state, store, buffer })
                : h(OutputPanel, { state, store }),
          ),
        ),
      )
    }

    // ── plugin body ────────────────────────────────────────────────────────

    const inject = ['slots']

    function apply(ctx) {
      // A THIRD view tab beside Chat and Trajectory: the requested workspace
      // toggle, with no shipped UI replaced.
      ctx.slots.inject('conversation.view', () =>
        ctx.slots.register(
          {
            name: 'conversation.view',
            id: 'workspace',
            order: 20,
            label: 'Workspace',
          },
          WorkspaceView,
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
