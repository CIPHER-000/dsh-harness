// Voice input — dictate into the composer.
//
// ── Where it lives ────────────────────────────────────────────────────────
// One small control at the left end of the composer tool row
// (`conversation.input.left`): an additive list slot with `replaceRisk: none`,
// so it sits beside the existing access-mode / attach chrome and never replaces
// any of it.
//
// ── How it writes text ────────────────────────────────────────────────────
// Through the composer's own public action, `inputActions.setDraft(nextDraft)` —
// the single supported draft write path. It takes the FULL next draft, so this
// control reads the current draft from the `useInput` snapshot and appends to it.
// It never dispatches synthetic keystrokes into the textarea: that would fight
// the input machine's undo log, occurrence table and paste matching, and it would
// break the moment the composer changed shape.
//
// It also refuses to write while the input phase is not `plain`, because during
// adjudication/submission the draft belongs to an in-flight submission.
//
// ── Which engine ──────────────────────────────────────────────────────────
// The Web Speech API. It needs no dependency, no server route, no API key and no
// credential — which matters here, since this harness deliberately does not hand
// secrets to the frontend. In Chrome that API is backed by Google's speech
// service, so dictation requires a network connection and the audio is processed
// remotely. That is stated in the control's tooltip rather than hidden.
//
// ── Honest degradation ────────────────────────────────────────────────────
// If the browser has no SpeechRecognition, the control renders NOTHING: a
// permanently dead microphone is worse than an absent one. If permission is
// refused, no device exists, or the service is unreachable, the control says
// exactly which of those happened and stops — it never pretends to be listening.

window.__ModuleLoader__.load({
  id: 'dsh-voice-input-ui',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const { useState, useRef, useEffect, useMemo, useCallback } = React

    // ── styles ─────────────────────────────────────────────────────────────
    const CSS = `
.vi_root{display:inline-flex;align-items:center;gap:6px;min-width:0}
.vi_btn{display:inline-flex;align-items:center;gap:5px;height:28px;min-width:28px;padding:0 6px;box-sizing:border-box;border:1px solid transparent;border-radius:14px;background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer;font-size:11px;line-height:1;flex:none;transition:color .12s ease,background .12s ease,border-color .12s ease}
.vi_btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-fill-l2)}
.vi_btn:disabled{opacity:.45;cursor:default}
.vi_btnOn{color:#c0453b;border-color:rgba(192,69,59,.45);background:rgba(192,69,59,.1)}
.vi_btnOn:hover:not(:disabled){color:#c0453b;background:rgba(192,69,59,.16)}
.vi_btnErr{color:#c08a2e}
.vi_ring{position:relative;display:inline-flex;align-items:center;justify-content:center}
.vi_btnOn .vi_ring::after{content:'';position:absolute;inset:-4px;border-radius:50%;border:1px solid rgba(192,69,59,.55);animation:vi_pulse 1.35s ease-out infinite}
@keyframes vi_pulse{0%{transform:scale(.72);opacity:.9}70%{transform:scale(1.25);opacity:0}100%{opacity:0}}
.vi_text{max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;color:var(--dsw-alias-label-secondary)}
.vi_interim{color:var(--dsw-alias-label-tertiary);font-style:italic}
.vi_err{max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:#c08a2e}
@media (max-width:760px){.vi_text,.vi_err{display:none}}
`

    const STYLE_ID = 'dsh-voice-input-ui/voice.css'
    if (typeof document !== 'undefined') {
      if (document.querySelector('style[data-plugin-css=' + JSON.stringify(STYLE_ID) + ']') === null) {
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-voice-input-ui'
        tag.dataset.pluginCss = STYLE_ID
        tag.textContent = CSS
        document.head.appendChild(tag)
      }
    }

    // ── pure helpers (unit-tested shape, no DOM needed) ────────────────────

    /**
     * Append one recognised segment to the current draft.
     *
     * A single space is inserted unless the draft is empty or already ends in
     * whitespace, so a dictation run does not produce `helloworld` or a double
     * space at hand-off points.
     * @param {string} current - the draft as it stands now
     * @param {string} segment - one finalised transcript segment
     * @returns {string} the next full draft (unchanged when the segment is blank)
     */
    function appendSegment(current, segment) {
      const text = String(segment ?? '').trim()
      if (text === '') return String(current ?? '')
      const base = String(current ?? '')
      if (base === '') return text
      return /\s$/.test(base) ? base + text : base + ' ' + text
    }

    /** A human explanation for each Web Speech error code. */
    function messageFor(code) {
      switch (code) {
        case 'not-allowed':
        case 'service-not-allowed':
          return 'Microphone permission was refused — allow it in the browser and try again.'
        case 'audio-capture':
          return 'No microphone was found on this machine.'
        case 'network':
          return 'The speech service is unreachable (dictation needs a network connection).'
        case 'no-speech':
          return 'I did not hear anything — tap the microphone and speak.'
        case 'aborted':
          return 'Dictation stopped.'
        case 'language-not-supported':
          return 'This language is not supported by the speech service.'
        default:
          return 'Dictation failed' + (code ? ' (' + code + ')' : '') + '.'
      }
    }

    /** The speech-recognition constructor, read lazily so it is never captured stale. */
    function recognitionCtor() {
      if (typeof window === 'undefined') return undefined
      const ctor = window.SpeechRecognition ?? window.webkitSpeechRecognition
      return typeof ctor === 'function' ? ctor : undefined
    }

    /** The language tag to dictate in. */
    function preferredLanguage() {
      if (typeof document !== 'undefined' && document.documentElement.lang) {
        return document.documentElement.lang
      }
      return typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US'
    }

    // ── the control ────────────────────────────────────────────────────────

    const ICON_MIC = 'M8 1.5a2 2 0 0 0-2 2v4.2a2 2 0 0 0 4 0V3.5a2 2 0 0 0-2-2Z'
    const ICON_STAND = 'M3.4 7.6a4.6 4.6 0 0 0 9.2 0M8 12.2v2.3M5.6 14.5h4.8'

    function MicGlyph(props) {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { fill: 'currentColor', d: ICON_MIC }),
        h('path', { fill: 'none', stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-linecap': 'round', d: ICON_STAND }),
      )
    }

    function StopGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': 'true', style: { display: 'block' } },
        h('rect', { x: 4.5, y: 4.5, width: 7, height: 7, rx: 1.4, fill: 'currentColor' }),
      )
    }

    function VoiceControl(props) {
      // Hooks first, unconditionally: the support check decides rendering, not
      // hook order.
      const input = props.useInput((state) => state)
      const supported = useMemo(() => recognitionCtor() !== undefined, [])
      const [status, setStatus] = useState('idle') // idle | listening | error
      const [interim, setInterim] = useState('')
      const [notice, setNotice] = useState(null)

      const recognitionRef = useRef(null)
      const wantListening = useRef(false)
      const restartBudget = useRef(0)
      const draftRef = useRef(input?.draft ?? '')
      draftRef.current = input?.draft ?? ''

      const actions = props.inputActions
      const busy = input?.phase !== undefined && input.phase !== 'plain'
      const canWrite = typeof actions?.setDraft === 'function' && !busy

      /**
       * Append a finalised segment to whatever the draft is RIGHT NOW.
       *
       * Reading the live draft from a ref (rather than remembering the draft that
       * existed when dictation started) means typing during dictation is preserved
       * instead of being overwritten by the next recognised phrase.
       */
      const commit = useCallback(
        (segment) => {
          if (typeof actions?.setDraft !== 'function') return
          const next = appendSegment(draftRef.current, segment)
          if (next === draftRef.current) return
          actions.setDraft(next)
          draftRef.current = next
        },
        [actions],
      )

      const stop = useCallback(() => {
        wantListening.current = false
        restartBudget.current = 0
        const recognition = recognitionRef.current
        recognitionRef.current = null
        if (recognition !== null && recognition !== undefined) {
          try {
            recognition.abort()
          } catch {
            // Already finished.
          }
        }
        setInterim('')
        setStatus((previous) => (previous === 'error' ? 'error' : 'idle'))
      }, [])

      const start = useCallback(() => {
        const Ctor = recognitionCtor()
        if (Ctor === undefined) {
          setStatus('error')
          setNotice('This browser has no speech recognition, so dictation is unavailable.')
          return
        }
        setNotice(null)
        setInterim('')
        restartBudget.current = 3
        let recognition
        try {
          recognition = new Ctor()
        } catch (error) {
          setStatus('error')
          setNotice('Could not start the speech recogniser: ' + String((error && error.message) || error))
          return
        }
        recognition.lang = preferredLanguage()
        recognition.continuous = true
        recognition.interimResults = true
        recognition.maxAlternatives = 1

        recognition.onstart = () => {
          setStatus('listening')
        }
        recognition.onresult = (event) => {
          let pending = ''
          for (let index = event.resultIndex; index < event.results.length; index += 1) {
            const result = event.results[index]
            const transcript = result[0] ? result[0].transcript : ''
            if (result.isFinal) commit(transcript)
            else pending += transcript
          }
          setInterim(pending.trim())
        }
        recognition.onerror = (event) => {
          const code = String((event && event.error) || '')
          const fatal = code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture'
          if (fatal || code === 'network' || code === 'language-not-supported') wantListening.current = false
          // A pause in speech is not an error worth shouting about.
          if (code === 'no-speech') return
          setStatus('error')
          setNotice(messageFor(code))
        }
        recognition.onend = () => {
          setInterim('')
          recognitionRef.current = null
          if (wantListening.current && restartBudget.current > 0) {
            // Chrome ends the session on a pause; continue dictating rather than
            // silently stopping mid-sentence. The budget stops a hot loop when the
            // service keeps refusing to start.
            restartBudget.current -= 1
            try {
              recognition.start()
              recognitionRef.current = recognition
              return
            } catch {
              wantListening.current = false
            }
          }
          wantListening.current = false
          setStatus((previous) => (previous === 'error' ? 'error' : 'idle'))
        }

        recognitionRef.current = recognition
        wantListening.current = true
        try {
          recognition.start()
          setStatus('listening')
        } catch (error) {
          wantListening.current = false
          recognitionRef.current = null
          setStatus('error')
          setNotice('Could not start dictation: ' + String((error && error.message) || error))
        }
      }, [commit])

      const toggle = useCallback(() => {
        if (status === 'listening') stop()
        else start()
      }, [start, status, stop])

      // Never leave the microphone open behind a closed view.
      useEffect(
        () => () => {
          wantListening.current = false
          const recognition = recognitionRef.current
          recognitionRef.current = null
          if (recognition !== null && recognition !== undefined) {
            try {
              recognition.abort()
            } catch {
              // Already finished.
            }
          }
        },
        [],
      )

      // An unsupported browser gets no control at all, rather than a dead one.
      if (!supported) return null

      const listening = status === 'listening'
      const live = interim !== ''
      const label = listening
        ? live
          ? 'Listening: ' + interim
          : 'Listening — speak, then tap to stop'
        : notice !== null
          ? notice
          : 'Dictate with your voice. Chrome sends the audio to its speech service, so this needs a network connection.'
      const stateClass = listening ? 'vi_btn vi_btnOn' : notice !== null ? 'vi_btn vi_btnErr' : 'vi_btn'

      return h(
        'span',
        { className: 'vi_root' },
        h(
          'button',
          {
            type: 'button',
            className: stateClass,
            onClick: toggle,
            disabled: !canWrite && listening === false,
            title: canWrite ? label : busy ? 'Dictation is unavailable while a message is being sent.' : label,
            'aria-label': listening ? 'Stop dictation' : 'Dictate with your voice',
            'aria-pressed': listening ? 'true' : 'false',
          },
          h('span', { className: 'vi_ring' }, h(listening ? StopGlyph : MicGlyph)),
        ),
        listening && live
          ? h('span', { className: 'vi_text vi_interim', title: interim }, interim)
          : null,
        !listening && notice !== null
          ? h('span', { className: 'vi_err', title: notice }, notice)
          : null,
      )
    }

    // ── plugin body ────────────────────────────────────────────────────────

    const inject = ['slots']

    function apply(ctx) {
      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'voice-input',
            order: 10,
            label: 'Dictate',
          },
          VoiceControl,
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.appendSegment = appendSegment
    exports.messageFor = messageFor
    return module.exports
  },
})
