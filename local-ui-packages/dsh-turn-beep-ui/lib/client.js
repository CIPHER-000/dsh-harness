// Turn-completion beep — a small two-note chime.
//
// ── What it does ────────────────────────────────────────────────────────────
// When an agent turn FINISHES (the live session snapshot flips `running`
// true → false) while the GUI is not the window you are looking at, it plays a
// quiet chime: you hear that the task is done and can come back to the dsh
// window instead of checking periodically.
//
// ── Where it lives ──────────────────────────────────────────────────────────
// One invisible watcher in `conversation.composer.dock` — an additive list slot
// (replaceRisk: none) in the band under the composer, where it renders null and
// therefore never touches layout. A session-scoped slot keeps it mounted across
// the whole conversation, and it receives the live `ConversationSnapshot` as an
// owner prop, so it sees `running` flip exactly when a turn ends. Initial mount
// never beeps: only a live true → false transition counts, so reloading the
// page or scrolling the transcript stays silent.
//
// ── Why it only beeps when unfocused ────────────────────────────────────────
// `document.hidden` (minimized / another tab) or `!document.hasFocus()` (another
// window on top) means you cannot see the reply arrive. While the GUI has
// focus it stays silent on purpose — a chime you are already watching for is
// just noise.
//
// ── Audio reliability ───────────────────────────────────────────────────────
// Web Audio needs a user gesture before it may play. The first pointerdown or
// keydown in this page unlocks a lazily-created AudioContext, so the chime
// works while the tab is in the background afterwards. If the browser has no
// AudioContext at all, the feature degrades to nothing rather than erroring.
//
// ── Debug hook ──────────────────────────────────────────────────────────────
// window.__dshTurnBeep = { play, shouldAlert, state } for a manual check.

window.__ModuleLoader__.load({
  id: 'dsh-turn-beep-ui',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')

    // ── audio plumbing ──────────────────────────────────────────────────────
    let audioContext = null
    let gestureSeen = false
    let lastBeepAt = 0

    function makeContext() {
      try {
        const Ctor = typeof window !== 'undefined'
          ? (window.AudioContext || window.webkitAudioContext)
          : undefined
        if (typeof Ctor !== 'function') return null
        return new Ctor()
      } catch {
        return null
      }
    }

    /** Lazily create + resume the context. Safe to call any number of times. */
    function ensureAudio() {
      if (audioContext === null) {
        audioContext = makeContext()
        if (audioContext === null) return null
      }
      if (audioContext.state === 'suspended') {
        try { audioContext.resume().catch(() => {}) } catch {}
      }
      return audioContext
    }

    // The first real gesture in this page unlocks audio for background use.
    if (typeof window !== 'undefined' && !window.__dshTurnBeepGestureHooked) {
      window.__dshTurnBeepGestureHooked = true
      const unlock = () => {
        gestureSeen = true
        ensureAudio()
      }
      window.addEventListener('pointerdown', unlock, { capture: true, passive: true })
      window.addEventListener('keydown', unlock, { capture: true, passive: true })
    }

    /**
     * A quiet two-note "done" chime: G5 then C6, sine waves with a fast attack
     * and a smooth exponential decay. ~280 ms total, ~0.14 peak gain.
     */
    function playFinishBeep() {
      const ctxAudio = ensureAudio()
      if (ctxAudio === null) return
      let now = ctxAudio.currentTime + 0.02
      if (lastBeepAt !== 0 && now <= lastBeepAt + 0.05) now = lastBeepAt + 0.05
      lastBeepAt = now
      const notes = [
        { freq: 830, offset: 0, duration: 0.1 },
        { freq: 1046, offset: 0.12, duration: 0.16 },
      ]
      for (const note of notes) {
        const start = now + note.offset
        const osc = ctxAudio.createOscillator()
        const gain = ctxAudio.createGain()
        osc.type = 'sine'
        osc.frequency.value = note.freq
        gain.gain.setValueAtTime(0.0001, start)
        gain.gain.exponentialRampToValueAtTime(0.14, start + 0.012)
        gain.gain.exponentialRampToValueAtTime(0.0001, start + note.duration)
        osc.connect(gain)
        gain.connect(ctxAudio.destination)
        osc.start(start)
        osc.stop(start + note.duration + 0.02)
        try {
          osc.onended = () => {
            try { osc.disconnect() } catch {}
            try { gain.disconnect() } catch {}
          }
        } catch {}
      }
    }

    /** True when the GUI is not the window the user is looking at. */
    function shouldAlert() {
      if (typeof document === 'undefined') return false
      return document.hidden || document.hasFocus() === false
    }

    // ── the watcher (renders nothing) ────────────────────────────────────────
    function TurnBeep(props) {
      const session = props.session
      const sessionId = session ? session.sessionId : null
      const running = session ? session.running === true : false
      const prevRunning = React.useRef(undefined)

      React.useEffect(() => {
        if (prevRunning.current === true && running === false && shouldAlert()) {
          playFinishBeep()
        }
        prevRunning.current = running
      }, [sessionId, running])

      return null
    }

    // ── plugin body ──────────────────────────────────────────────────────────
    function apply(ctx) {
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'turn-beep', order: 1000 },
          TurnBeep,
        ),
      )
      if (typeof window !== 'undefined') {
        window.__dshTurnBeep = {
          play: playFinishBeep,
          shouldAlert,
          state: () => ({ gestureSeen, audioState: audioContext === null ? null : audioContext.state }),
        }
      }
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
