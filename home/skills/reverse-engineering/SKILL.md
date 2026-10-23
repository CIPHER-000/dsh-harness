---
name: reverse-engineering
description: Reverse engineer apps and binaries with REA (rea-agents) from the shell — overview an app, statically reconstruct a JavaScript/Electron bundle, inspect an APK or .NET assembly, or read native code — getting evidence and stated limitations instead of guesses.
whenToUse: Use when you need to understand how something works without its source — a shipped desktop/mobile app, an Electron or JavaScript bundle, a native binary, a WASM module, a .NET assembly, a firmware image, a packet capture, or a web page's loaded code. Also use it when the user asks "how does this app do X", "what is this binary doing", or "can we reimplement this feature".
---

# Reverse engineering with REA

REA ("Reverse Engineer Anything") is installed **globally** and is on `PATH`, so it
works from any project directory. It analyses locally, returns *Evidence* with the
limitations behind each conclusion, and knows about native binaries,
JavaScript/Electron apps, .NET assemblies, Android packages, WASM, firmware, packet
captures, and websites.

```powershell
rea --version           # -> 6.7.0
rea doctor              # is this machine ready, and for what
```

Installed with `npm install -g rea-agents@6.7.0`, so the launcher sits in the global
npm bin (`C:\Users\USER\AppData\Roaming\npm\rea.cmd`, the same directory as `dsh`).
Invoke it as plain `rea` from wherever you are — do **not** vendor a copy into a
project. A source clone exists for reading docs at `C:\Users\USER\.dsh\rea-source`
(its `docs/` and `AGENTS.md` are worth reading; it is *source only* and cannot run
without building, which is why the global package is what you actually use).

## Do NOT mount REA as an MCP server

REA also ships an MCP server (`rea mcp`), and `rea setup --client dsh` will happily
add a row to `~/.dsh/cordis.patch.yml`. **Don't.** Its catalog is 207 tools /
3,158,396 characters — roughly **790k tokens in every request**, before a single
message. `dsh-mcp-client` has no include/exclude filter, REA has no subset flag,
and `ToolRestriction` accepts only exact tool names with no pattern matching. That
is why this skill drives the CLI: zero context cost, the same 207 operations, and no
row to maintain as REA's tool list changes.

## Check what works HERE before planning

```powershell
rea doctor                 # environment readiness, per-check
rea capabilities           # every provider + operation, with availability and effects
rea <command> --help       # exact flags for one command
rea <command> --schema     # JSON Schema for its arguments
```

Readiness on this machine was last verified as: node 26.4.0 OK, win32/x64 OK,
**Hopper missing, Ghidra missing (`GHIDRA_INSTALL_DIR` unset), IDA not registered**,
and the macOS-native providers `unsupported_host`. So JavaScript/Electron, web,
Android, .NET, WASM, firmware, pcap and sqlite analysis work today; **native binary
decompilation needs an engine installed first** (`rea setup` can install Hopper with
the user's approval). Re-run `doctor` rather than trusting this paragraph.

The global install also skipped `frida`'s install script (npm's `allow-scripts`
policy), so dynamic instrumentation via Frida may be unavailable until
`npm install -g --allow-scripts=frida rea-agents@6.7.0` is run.

**Exit codes are not a reliable success signal.** `--version` exits 0, while
`doctor`, `capabilities` and even a successful `inspect-artifact` report non-zero
(or `-1`) while printing a complete, valid payload. Judge by the output
(`--format json`), not the status.

Two limits found by running it, not by reading docs:

- **A 64 MiB input read budget** (`max_file_bytes: 67108864`, `max_entries: 16384`).
  A large target is refused with `resource_constraint` — e.g. `inspect-pe-resources`
  on `C:\Program Files\nodejs\node.exe` fails on file size. Point at a smaller
  artifact, or raise the budget deliberately.
- **`inspect-artifact` is the generic entry point that works on Windows.** On a PE
  it returns a real Evidence record: `evidence_id`, subject with a sha256 digest,
  `format: pe`, provider `rea-artifact-graph`, `predicate_type: rea.analysis`, plus
  a `normalized_result` tree of ids and substeps. `inspect-binary-layout` instead
  routes to a `pwntools-elf` provider that answers `capability_unavailable` —
  "supports Linux x64 only" — so treat it as Linux/ELF, not Windows.

## Keep output bounded — this matters more than anything else here

Analyses return large Evidence blobs. Always bound them, and widen only when a
narrow answer was insufficient:

```powershell
rea analyze <target> --format json --token-limit 2000
rea inspect <target> --token-limit 1500
rea <command> --filter-output foo,bar.baz          # keep only these key paths
rea <command> --token-count                        # size it before you read it
```

`--format` is `toon|json|yaml|md|jsonl`; `--full-output` disables the envelope
trimming; `--llms` prints an LLM-readable manifest of the whole CLI surface.

## Usual workflow

1. **Overview first, detail second.** `analyze` (app overview) or `inspect`
   (overview with evidence), then `inspect-artifact` for one artifact's
   observations and suggested next probes. Only then go narrow.
2. **Then go specific:** `function` (one complete function with evidence),
   `decompile` (one part as code), `instructions` (raw instructions without
   decompiling), `inspect-native-instruction` (decoded operands).
3. **Never present one narrow result as a conclusion.** REA's value is the evidence
   trail; carry its `limitations` into what you tell the user.

Command families (run `--help` for exact arguments; there are 200+):

| Target | Start with |
|---|---|
| JavaScript / Electron app | `analyze-javascript-application`, `inspect-electron-fuses`, `inspect-electron-page` |
| Web page / bundle | `analyze-web-bundle`, `inspect-web-page`, `capture-browser-scenario`, `export-web-scripts` |
| Native binary | `inspect-artifact` first (works on a PE with no engine); then `function`, `decompile`, `inspect-go-binary`, `inspect-rust-binary`. `inspect-binary-layout` is ELF/Linux-x64 only in practice |
| Android | `inspect-android-package`, `decode-android-resources`, `inspect-android-class`, `inspect-android-method` |
| .NET / managed | `inspect-managed-artifact`, `inspect-managed-members`, `compare-managed-members` |
| WASM | `inspect-wasm-artifact`, `compare-wasm-interfaces` |
| Other artifacts | `inspect-firmware-regions`, `inspect-pcap-capture`, `inspect-sqlite-database`, `inspect-plist` |
| Comparing runs | `compare`, `inspect-evidence-bundle`, `evidence-export`, `evidence-import` |

## Rules of engagement

- **Check `effects` in `capabilities` before running anything.** Operations are
  tagged `launches_process`, `may_show_ui`, `may_access_network`,
  `may_write_filesystem`. Ask the user before you launch a target application,
  touch the network on their behalf, or analyse something they did not point you at.
- **Analyse, don't attack.** REA explains how software works. It is not a licence to
  bypass licence checks, DRM, or someone else's terms, and the repo ships a
  `DISCLAIMER.md`. If a request drifts that way, say so plainly.
- **Prefer the existing browser skill for interaction.** For clicking through a live
  page, `browser-testing` (Playwright MCP) is the right tool; reach for REA when you
  need the *code* behind a page, captured evidence, or a stable artifact.
- **Cite the command you ran** when you report a finding, so the user can replay it.

## If the user later wants native MCP tools

It is possible without the 790k-token tax, but it is real work: mount the server and
add a small restriction plugin that allows a curated set of `mcp__rea__*` names
(exact names — no globs), ideally inside its own `dsh --profile` composition. Ask
before doing it; the CLI covers the same ground today.
