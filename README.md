# DSH Harness Backup

A portable, version-pinned snapshot of the **customized DeepSeek Harness (`dsh`)** that runs on this machine — so the whole setup survives a PC wipe and can be restored on another computer in minutes.

The upstream CLI is the public npm package `@deepseek-ai/dsh@0.1.1-rc.2` (see [`VERSION`](VERSION)); it is **not** vendored here. This repo preserves everything that is *not* re-creatable from npm: the home-level composition patch, the hand-written plugins, the skills, and the custom browser UI bundles.

## Contents

| Path | What it is |
|---|---|
| `home/cordis.patch.yml` | Home-level Cordis composition patch applied to every profile: MCP servers (GitHub, Render, Netlify, browser), `browser-lease`, `browser-file-picker` (native attach dialog), `credential-broker`, `agent-team` orchestration, `code-workspace` IDE tab (tree, editor, diffs, new file/folder), `voice-input`, `turn-beep` chime. Tokens are placeholders. |
| `home/settings.yaml` | Model-provider tweaks: local llama.cpp endpoint, OpenCode Go compatibility fixes, DeepSeek V4-Flash vision correction, default agent model. |
| `home/plugins/` | Host-plane plugin sources mounted by the patch: `agent-team`, `browser-lease`, `browser-file-picker`, `code-workspace`, `credential-broker` (with tests). |
| `home/skills/` | User skills: `browser-testing`, `reverse-engineering`. |
| `home/profiles/{web,headless}/` | Profile manifests (`package.json`, `cordis.yml`, `cordis.patch.yml`, lockfiles). |
| `local-ui-packages/` | The four hand-written browser bundles installed into the profile's `node_modules`: `dsh-agent-team-dashboard`, `dsh-code-workspace-ui`, `dsh-voice-input-ui`, `dsh-turn-beep-ui`. They exist nowhere else. |
| `extras/dsh-browser/` | Small CDP debug helper (optional; not mounted by the patch). |

### Intentionally NOT included

`.dsh/.credentials.yaml` (credential store), `sessions/`, `attachments/`, `browser-profile/` (browser logins/cookies), `storages/`, `backups/`, `rea-source/`, `llm-deepseek/`, `*.log` — machine/session data, not harness features.

## Restore on a new Windows machine

Prerequisites: Node.js LTS (tested v26.4), npm, pnpm (tested 12.x), Git.

1. Clone and enter the repo:
   ```
   git clone https://github.com/CIPHER-000/dsh-harness
   cd dsh-harness
   ```
2. Install the pinned CLI:
   ```
   npm install -g @deepseek-ai/dsh@0.1.1-rc.2
   ```
3. Run the restore script (copies `home/` into `%USERPROFILE%\.dsh`, drops the UI bundles into `~/.dsh/profiles/node_modules`, rewrites `C:\Users\USER` paths to your profile, and runs `pnpm install` for the web profile if its `node_modules` is missing):
   ```
   powershell -ExecutionPolicy Bypass -File .\setup.ps1
   ```
   Optional flags: `-InstallDsh` (run step 2 from the script), `-WithDshBrowser` (also restore `extras/dsh-browser` to `~/dsh-plugins/`).
4. Provide credentials:

   **MCP tokens** in `%USERPROFILE%\.dsh\cordis.patch.yml` — replace the placeholders, or set these env vars *before* running setup and it substitutes them:

   | placeholder | replace with |
   |---|---|
   | `YOUR_GITHUB_MCP_PAT` | GitHub PAT for `api.githubcopilot.com/mcp` |
   | `YOUR_RENDER_MCP_TOKEN` | Render API token |
   | `YOUR_NETLIFY_PAT` | Netlify personal access token |

   **Provider API keys** (env vars referenced by `settings.yaml`): `DEEPSEEK_API_KEY`, `OPENCODE_GO_API_KEY`, `OPENROUTER_API_KEY`, `LOCAL_DEEPSEEK_API_KEY`.
5. Start the GUI:
   ```
   dsh web
   ```
   then open http://127.0.0.1:3080.

## Restore on macOS / Linux

`./setup.sh` performs the same restore into `$HOME/.dsh` (path rewrite via sed, token substitution from the same env vars). Windows-specific pieces (installed-Chrome launch, `C:\` file URLs) are best-effort there; the GUI and plugins work.

## Never commit secrets

`cordis.patch.yml` in this repo contains only placeholders. If you edit your local `~/.dsh/cordis.patch.yml` later, re-sync with `sync.ps1` — it redacts token-shaped strings (`github_pat_*`, `ghp_*`, `gho_*`, `rnd_*`, `nfp_*`, `sk-*`) and refuses to commit if any remain. Review `git diff` before pushing anyway.

## Keeping it up to date

After changing the local harness, re-snapshot and push:

```
powershell -ExecutionPolicy Bypass -File .\sync.ps1
```

It copies the live `~/.dsh` config, plugins, skills (and `.agent-presets/` if you add any), custom UI bundles, and `extras/dsh-browser`; redacts secrets; commits as `sync: <date>`; and pushes to `origin/main`. Use `-NoPush` to stage locally only.

## Layout

```
VERSION                     CLI version pin
setup.ps1 / setup.sh        restore scripts
sync.ps1                    re-snapshot + push
home/                       copied into %USERPROFILE%\.dsh
  cordis.patch.yml          composition patch (tokens redacted)
  settings.yaml
  plugins/                  agent-team, browser-lease, code-workspace, credential-broker
  skills/                   browser-testing, reverse-engineering
  profiles/{web,headless}/
local-ui-packages/          -> ~/.dsh/profiles/node_modules/
extras/dsh-browser/         optional CDP helper
```

## Notes

- **Path rewrite:** setup rewrites `C:\Users\USER` (and `C:/Users/USER`) in the copied YAML to your actual profile (browser-profile dir, `file:///` plugin URLs). If your Windows user is not `USER`, this keeps the composition valid.
- **REA:** the reverse-engineering skill expects the `rea` (rea-agents) CLI, which is not vendored (large binary). Install it separately.
- **MCP server packages** (`playwright-mcp`, `mcp-remote`, `netlify-mcp`) come from the profile's `pnpm install`; the `mcp-browser` row drives the installed Google Chrome.
- **Fresh profiles:** if you restore onto a machine where `dsh web` has never run, the CLI may regenerate `profiles/web` scaffolding; the restored `cordis.patch.yml`/`package.json` remain authoritative.
