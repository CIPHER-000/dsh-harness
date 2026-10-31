---
name: browser-testing
description: Drive a real Chrome window with the mcp__browser__* tools to test web work yourself — navigate, click, type, read the DOM, and check console errors and failed requests — instead of asking the user to look and report back.
whenToUse: Use whenever the work has a browser-visible surface — testing a local dev server, verifying a UI change actually renders and responds, reproducing a front-end bug, checking a deployed page, or confirming a form/flow works end to end. Also use it before claiming any web change is done.
---

# Browser testing

The harness runs a Playwright MCP server (`@playwright/mcp`) that drives a **real,
headed Google Chrome window** on the user's desktop. Its tools appear in the tool
catalog as `mcp__browser__*`. The browser launches on the first tool call and the
window is visible, so the user can watch the run.

This exists so you verify your own web work instead of handing the user a list of
steps and waiting. If a change has a browser-visible surface, test it here before
saying it works.

## The loop

1. **`mcp__browser__browser_navigate`** to the URL.
2. **`mcp__browser__browser_snapshot`** to get the accessibility tree. This is how
   you find things — it is cheaper and far more reliable than reading a screenshot.
3. **Act**: `browser_click`, `browser_type`, `browser_press_key`, `browser_hover`,
   `browser_select_option`, `browser_fill_form`, `browser_drag`.
4. **Verify** with `browser_evaluate` (exact assertions), another snapshot (state
   changed), or a screenshot (appearance). Then re-snapshot before the next action.

## Targeting elements

The `target` argument on `click`/`type`/`hover`/`evaluate` accepts **either**:

- a snapshot ref — `e3` — from the most recent snapshot, or
- a **CSS selector** — `#go`, `[data-testid="increment"]`, `button.submit`.

Snapshots print refs like `button "Go" [ref=e3]`. **Refs go stale as soon as the DOM
changes**, so re-snapshot after every mutation rather than reusing an old ref. When
the page has stable hooks, a CSS selector survives re-renders and is usually the
better choice.

## Verification that actually proves something

Prefer, in this order:

| Goal | Tool |
|---|---|
| Exact value/state assertion | `browser_evaluate` — returns JSON you can reason about |
| "The right controls exist / state changed" | `browser_snapshot` |
| "It looks right" — layout, CSS, spacing, images | `browser_take_screenshot` |
| Async UI settled | `browser_wait_for` (`text`, `textGone`, or `time`) |

`browser_take_screenshot` returns a real image you can see, so it is the only way to
judge *appearance*. Use it for layout/CSS work; do not use it to find elements.

A click "succeeding" only means the click dispatched. Always confirm the effect:
re-read the DOM, or assert with `browser_evaluate`.

## Console and network are the highest-value checks

For front-end work these find bugs that snapshots never show:

- The **navigate and action results themselves report the console error count**, and
  point at a saved console log file. Read that file — it gives level, message, and
  `file:line`.
- `browser_console_messages` returns entries (filterable by level).
- `browser_network_requests` lists requests; failed ones show their status. Static
  assets are hidden by default, so what remains is usually the interesting part. Use
  `browser_network_request` with an index for full headers/body of one request.

Check these **before** declaring a page healthy. A page can look perfect in a
screenshot while throwing errors and 404ing its API calls.

## Testing a local dev server

1. Start the server as a **background job** so it stays up.
2. `browser_navigate` to its URL (e.g. `http://127.0.0.1:3000`), then run the loop.
3. Kill the background job and `browser_close` when finished.

## Window toggle

- The window is **headed** — there is no headless mode to switch to.
- `browser_close` closes the browser window. The **next browser tool call relaunches
  it automatically**, which is the open/close toggle.
- The browser uses a **DSH-owned profile** at `C:\Users\USER\.dsh\browser-profile`,
  separate from the user's personal Chrome. Cookies, logins, and `localStorage`
  persist across restarts, so you do not have to re-authenticate every session.
  In-page JavaScript state does not persist.
- Reset the profile by deleting that directory while no browser tool call is in
  flight. Do this if stale `localStorage` makes results confusing.
- `browser_tabs` lists, opens, selects, and closes tabs/windows (`list`, `new`,
  `select`, `close`) — use it for multi-window flows.

## File inputs and uploads

Playwright-MCP **intercepts every `<input type=file>` chooser** on its tabs (it
subscribes to the page's `filechooser` event and stores the chooser as a modal
state cleared only by `browser_file_upload`). The native OS dialog never appears:
a human click on an attach control shows nothing, and the pending chooser must be
completed by a tool call. Two working paths:

- **Agent-driven:** `browser_click` the attach control (the intercepted chooser is
  now open) → `browser_file_upload` with absolute local paths (`paths` omitted
  cancels the pending chooser).
- **User picks visually:** `browser_click` the attach control → call
  `pick_file_from_pc` (a native Windows Open dialog appears on the user's
  desktop) → `browser_file_upload` with the returned path(s). This is the bridge
  the `browser-file-picker` host plugin adds; use it whenever the user wants to
  choose a picture/document themselves.

Never claim a manual field click "attached" anything — without an upload call the
chooser stays pending.

## Pitfalls

- **Do not navigate to huge `data:` URLs.** Every later result echoes the page URL,
  so a large inline HTML payload bloats every response until outputs spill to files
  and burn context. Serve real files over HTTP instead (a plain static server is
  enough).
- **Large outputs spill to files.** When a result says
  `[Snapshot](...\.playwright-mcp\page-*.yml)` or `console-*.log`, that is a saved
  file — read it with the read tool. Playwright MCP writes these under
  `%TEMP%\.playwright-mcp\`.
- **One browser, shared — and it is leased.** There is a single MCP browser
  process for the whole DSH host, so every session, thread, and subagent drives
  the same window, the same browser context, and the same "current page". The
  `browser-lease` host plugin serializes access so two sessions cannot interleave
  their calls and corrupt each other's page.
  - The first session to call a browser tool holds the browser for the rest of
    that **turn**; the lease is released when that session goes idle.
  - A second session's browser call **waits** for the lease (up to ~2 minutes) and
    then proceeds normally. Waiting is the expected path, not a failure.
  - If it cannot get the lease in time, the call is **denied** with a message
    beginning "The shared browser is in use by …". That is not a bug and not a
    transient network error: another session genuinely owns the page right now.
    Do not hammer retries. Finish or hand off, tell the user another session is
    using the browser, and retry once that work has stopped.
  - A session that touches the browser once and then does several minutes of
    unrelated work keeps the lease for that whole turn, so a second session will
    wait and may eventually be denied. That trade-off is deliberate: a visible,
    recoverable denial beats silently corrupting another session's page.
  - Practical consequence: browser work is **serialized, not parallel**. Never
    assume two agents can drive the browser at once, and do not fan out browser
    verification across parallel subagents — one owns it, the rest wait.
- **`browser_run_code_unsafe`** runs arbitrary Playwright code (`async (page) => …`).
  Powerful for setups the other tools do not cover; use sparingly.
- **`browser_wait_for` silently truncates long waits — do not trust its return
  value.** Measured 2026-09-08: `time: 120` returned after ~35s, and `time: 300`
  returned after ~35.3s, while both reported "Waited for 120"/"Waited for 300".
  The tool echoes the *requested* duration, not the elapsed one, so a long wait
  looks successful while having covered only ~35 seconds. For a genuine long
  pause, repeat shorter waits, or poll with `browser_evaluate` / `browser_snapshot`
  until the real condition is true. Never treat "Waited for 300" as evidence that
  300 seconds passed. (Root cause is inside Playwright MCP, not DSH: the harness
  has no blanket tool-call timeout.)
- **Text may not be visible yet.** If a click or assertion fails right after an
  action, use `browser_wait_for` rather than immediately re-snapshotting.

## Tool reference

`browser_navigate`, `browser_navigate_back`, `browser_snapshot`, `browser_find`,
`browser_click`, `browser_type`, `browser_press_key`, `browser_hover`,
`browser_drag`, `browser_drop`, `browser_select_option`, `browser_fill_form`,
`browser_file_upload`, `browser_handle_dialog`, `browser_wait_for`,
`browser_evaluate`, `browser_run_code_unsafe`, `browser_take_screenshot`,
`browser_resize`, `browser_emulate_media`, `browser_console_messages`,
`browser_network_requests`, `browser_network_request`, `browser_tabs`,
`browser_close`.

Config lives in the home patch layer, `~/.dsh/cordis.patch.yml`, under the
`mcp-browser` row.
