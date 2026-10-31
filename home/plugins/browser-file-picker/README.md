# Browser file picker — a native "Attach file" dialog for the agent browser

The shared browser is driven by Playwright-MCP. Its tabs subscribe to the page's
`filechooser` event to make `browser_file_upload` scriptable, which has one
visible consequence for humans: **the native Windows Open dialog is suppressed**.
A person clicking an attach control inside the agent's browser window sees
nothing happen; the pending chooser can only be completed by an upload tool call.

This host plugin restores a real picker path. It registers one model tool,
`pick_file_from_pc`, that shows the actual Windows file-picker on the user's
desktop and returns the absolute path(s) they chose:

1. the agent `browser_click`s the page's attach control (the intercepted chooser
   is now open),
2. the agent calls `pick_file_from_pc` — the user selects the file in the OS
   dialog,
3. the agent calls `browser_file_upload` with the returned path(s) to attach them.

Cancelling the picker, or calling `browser_file_upload` with no paths, cancels
the pending chooser.

## Mechanics

- Windows `System.Windows.Forms.OpenFileDialog`, run in a short-lived
  `powershell -STA` child (`pwsh` is resolved first when installed).
- The child writes one JSON line (`{ canceled, paths }`) to a temp file the
  moment the dialog closes; the tool polls that file, so a modal OS dialog never
  blocks the harness' own shell tool.
- The whole script is passed base64-encoded (`-EncodedCommand`), so no argument
  quoting or injection surface exists.
- One dialog at a time; `pickerTimeoutMs` (default 5 min) bounds an unanswered
  dialog so a turn cannot hang forever.

## Files

| Path | Purpose |
|---|---|
| `index.js` | Plugin body: shell resolution, picker child, tool registration |
| `package.json` | Package manifest (`type: module`) |

Mounted from `~/.dsh/cordis.patch.yml`, row `browser-file-picker` (`?rev=1`).

## Verification performed

- `resolvePowerShell()` resolved the inbox
  `C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe` on a machine
  without `pwsh`.
- The full spawn → `-EncodedCommand` → WinForms load → temp-JSON-file → JSON
  parse protocol returned the expected `{ canceled:false, paths:[…] }`.
- `ConvertTo-Json` shapes are arrays for both 1 and 0 paths
  (`{"paths":["…"]}`, `{"paths":[]}`), and `pick_file_from_pc` appeared in the
  live tool catalog after the HMR patch reload.

Selecting a file requires a human at the dialog — by design; that is the point.
