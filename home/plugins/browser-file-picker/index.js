// Browser file picker — a native "Attach file" dialog for the agent browser.
//
// ── The problem ─────────────────────────────────────────────────────────────
// Playwright-MCP intercepts every `<input type=file>` file chooser on its tabs:
// its Tab constructor subscribes to the page's `filechooser` event and stores the
// chooser as a modal state cleared only by the `browser_file_upload` tool. The
// consequence is that the native Windows Open dialog is suppressed — so when the
// USER manually clicks an attach control inside the agent's browser window,
// literally nothing happens, and the only way to complete the chooser is to have
// the model call browser_file_upload with absolute paths.
//
// ── The fix ────────────────────────────────────────────────────────────────
// This host plugin registers ONE model tool, `pick_file_from_pc`, that opens a
// real Windows file-picker (System.Windows.Forms.OpenFileDialog through a
// short-lived `pwsh -STA` child) on the user's desktop and returns the absolute
// path(s) they selected. The agent then completes the intercepted browser chooser
// with the existing `browser_file_upload` tool. Net effect: the user still picks
// the file visually in a native dialog; the agent still does the attaching.
//
// ── Why a child process writes a side-channel file ─────────────────────────
// The dialog is modal and the harness' own pwsh tool must never block a turn on
// it, so the plugin spawns pwsh with a hidden console, passes the whole script
// base64-encoded (no quoting/injection surface), and polls a temp JSON file that
// the script writes the moment the dialog closes. That keeps the tool awaitable
// (bounded by `pickerTimeoutMs`) without piping stdio through the sandbox.
//
// ── Plane ──────────────────────────────────────────────────────────────────
// HOST: `tools` is a host service and this row registers into the tool registry's
// GLOBAL layer, so every agent that has these tools composed sees it. It
// publishes no service and starts no server.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'browser-file-picker'

// `tools` is the whole point of this row.
export const inject = ['tools']

/** A permissive object output schema; the renderer carries the real projection. */
const OPEN_OBJECT = { type: 'object', additionalProperties: true }

/** One text content block. */
function text(value) {
  return [{ type: 'text', text: String(value) }]
}

/**
 * The PowerShell executable to run.
 *
 * `pwsh` (PowerShell 7+) is preferred when it is on PATH, but the inbox
 * `powershell.exe` (5.1) is always present on Windows and supports the same
 * `-STA -EncodedCommand` contract this plugin relies on. Resolving once up front
 * means a machine without `pwsh` still gets the picker instead of ENOENT.
 * @returns {string}
 */
export function resolvePowerShell() {
  if (process.platform !== 'win32') return 'powershell'
  const pathVar = process.env.PATH ?? process.env.Path ?? ''
  for (const name of ['pwsh.exe', 'powershell.exe']) {
    for (const dir of pathVar.split(';')) {
      if (dir.length === 0) continue
      const candidate = join(dir, name)
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        // An unreadable PATH entry is not fatal.
      }
    }
  }
  return 'powershell'
}

const DEFAULTS = {
  /** How long an unanswered dialog may block the tool before it fails cleanly. */
  pickerTimeoutMs: 300000,
}

/**
 * The PowerShell program run in the `pwsh -STA` child.
 *
 * It loads WinForms, opens the dialog over the user's desktop, and writes ONE
 * JSON line to `resultPath` as soon as the dialog closes (chosen or cancelled).
 * A plain `[System.IO.File]::WriteAllText` (UTF-8, no BOM) keeps the channel
 * readable by `JSON.parse` without stripping.
 * @param {string} resultPath - absolute temp-file path the child must write
 * @param {boolean} multiple
 * @returns {string}
 */
export function buildPickerScript(resultPath, multiple) {
  const escaped = String(resultPath).replaceAll("'", "''")
  const filter = [
    'All files (*.*)|*.*',
    'Pictures (*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp)|*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp',
    'Documents (*.pdf;*.doc;*.docx;*.txt;*.md)|*.pdf;*.doc;*.docx;*.txt;*.md',
  ].join('|')
  return [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
    "$dlg.Title = 'Select a file to attach'",
    `$dlg.Filter = '${filter}'`,
    `$dlg.Multiselect = ${multiple === true ? '$true' : '$false'}`,
    '$dlg.CheckFileExists = $true',
    '$dlg.RestoreDirectory = $true',
    "$pictures = [Environment]::GetFolderPath('MyPictures')",
    'if ((Test-Path -LiteralPath $pictures) -and $pictures) { $dlg.InitialDirectory = $pictures }',
    '$ok = $dlg.ShowDialog()',
    "$result = [ordered]@{ canceled = ($ok -ne [System.Windows.Forms.DialogResult]::OK); paths = @($dlg.FileNames) }",
    '$json = $result | ConvertTo-Json -Compress',
    `[System.IO.File]::WriteAllText('${escaped}', $json)`,
  ].join('\r\n')
}

/** Normalise the child's JSON into `{ canceled, paths }` with a real array. */
function normaliseResult(data) {
  const paths = Array.isArray(data?.paths)
    ? data.paths.filter((path) => typeof path === 'string' && path.length > 0)
    : typeof data?.paths === 'string' && data.paths.length > 0
      ? [data.paths]
      : []
  return { canceled: data?.canceled === true || paths.length === 0, paths }
}

/**
 * The plugin body.
 * @param {any} ctx
 * @param {Record<string, unknown>} config
 */
export function apply(ctx, config) {
  const options = { ...DEFAULTS, ...(config ?? {}) }
  const logger = ctx.logger ?? { info() {}, warn() {}, error() {} }
  const tools = ctx.tools
  /** Resolved once: `pwsh` when available, otherwise inbox `powershell.exe`. */
  const shellPath = options.shell ?? resolvePowerShell()

  /** One dialog at a time: two overlapping native modals would be unusable. */
  let busy = false

  /**
   * Show the Windows Open dialog and resolve with what the user picked.
   * @param {{ multiple: boolean }} options
   * @returns {Promise<{ canceled: boolean, paths: string[] }>}
   */
  function runPicker({ multiple }) {
    return new Promise((resolve, reject) => {
      if (busy) {
        reject(new Error('A file picker is already open — finish or cancel it first.'))
        return
      }
      busy = true
      const resultPath = join(tmpdir(), `dsh-picker-${randomUUID()}.json`)
      let finished = false
      const cleanup = () => {
        busy = false
        try {
          unlinkSync(resultPath)
        } catch {
          // Already gone.
        }
      }
      const settle = (error, value) => {
        if (finished) return
        finished = true
        cleanup()
        if (error !== null && error !== undefined) reject(error)
        else resolve(value)
      }
      const readResult = () => {
        try {
          const raw = readFileSync(resultPath, 'utf8').replace(/^\uFEFF/, '')
          settle(null, normaliseResult(JSON.parse(raw)))
        } catch (error) {
          settle(new Error(`The file picker returned an unreadable result: ${error?.message ?? String(error)}`))
        }
      }

      const script = buildPickerScript(resultPath, multiple)
      const encoded = Buffer.from(script, 'utf16le').toString('base64')
      let child
      try {
        child = spawn(
          options.shell ?? shellPath,
          ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
          { stdio: 'ignore', windowsHide: true },
        )
      } catch (error) {
        settle(new Error(`Could not start the file picker: ${error?.message ?? String(error)}`))
        return
      }
      child.once('error', (error) => {
        settle(new Error(`Could not start the file picker: ${error?.message ?? String(error)}`))
      })

      const startedAt = Date.now()
      const timer = setInterval(() => {
        if (finished) {
          clearInterval(timer)
          return
        }
        if (existsSync(resultPath)) {
          clearInterval(timer)
          readResult()
          return
        }
        if (Date.now() - startedAt > Number(options.pickerTimeoutMs)) {
          clearInterval(timer)
          try {
            child.kill()
          } catch {
            // Already exited.
          }
          settle(new Error('No file was chosen before the picker timed out.'))
        }
      }, 150)

      // When the dialog closes, the child exits right after writing the file.
      child.once('exit', () => {
        setTimeout(() => {
          if (finished) return
          if (existsSync(resultPath)) {
            clearInterval(timer)
            readResult()
          } else {
            clearInterval(timer)
            settle(new Error('The file picker closed without returning a result.'))
          }
        }, 400)
      })
    })
  }

  logger.info('[browser-file-picker] active — pick_file_from_pc is available')

  ctx.effect(
    () =>
      tools.register({
        name: 'pick_file_from_pc',
        description:
          'Open a REAL native Windows file-picker on the USER\'s desktop and return the absolute path(s) they chose. ' +
          'Use this whenever the user wants to attach a picture or document to a form in the agent-driven browser: ' +
          'Playwright-MCP intercepts native file-chooser dialogs, so a human click on an <input type=file> / attach ' +
          'control opens nothing visible. The working flow is: (1) browser_click the page\'s attach button/file field ' +
          'so the intercepted file chooser is open; (2) call pick_file_from_pc — the user selects the file in the OS ' +
          'dialog; (3) call browser_file_upload with the returned absolute paths to attach them. ' +
          'If the user cancelled, call browser_file_upload with no paths to cancel the pending chooser.',
        parameters: {
          type: 'object',
          properties: {
            multiple: {
              type: 'boolean',
              description: 'Allow choosing more than one file at once. Defaults to false.',
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: OPEN_OBJECT,
          render(_args, value) {
            if (value.canceled === true) {
              return text(
                'The user closed the file picker without choosing a file.\n' +
                  'If a browser file chooser is still intercepted, call browser_file_upload with no paths to cancel it.',
              )
            }
            return text(
              [
                'File(s) chosen by the user:',
                ...value.paths.map((path) => `  ${path}`),
                '',
                'Next: attach them with browser_file_upload using these absolute paths.',
              ].join('\n'),
            )
          },
        },
        async execute(args) {
          return await runPicker({ multiple: args?.multiple === true })
        },
      }),
    'browser-file-picker:pick_file_from_pc',
  )
}
