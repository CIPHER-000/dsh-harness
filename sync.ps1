#Requires -Version 5.1
<#
  Re-snapshot the live DSH harness home into this repository, redact secrets,
  commit and push to origin/main.

  Usage:
    powershell -ExecutionPolicy Bypass -File .\sync.ps1
    powershell -ExecutionPolicy Bypass -File .\sync.ps1 -NoPush
#>
param(
  [string]$DshHome = "$env:USERPROFILE\.dsh",
  [switch]$NoPush,
  [string]$Message
)

$ErrorActionPreference = 'Stop'
$repo = $PSScriptRoot

function Write-Info([string]$m) { Write-Host "[sync] $m" -ForegroundColor Cyan }

if (-not (Test-Path $DshHome)) { throw "DSH home not found: $DshHome" }

# --- fresh payload -----------------------------------------------------------
foreach ($d in 'home', 'local-ui-packages', 'extras') {
  $p = Join-Path $repo $d
  if (Test-Path $p) { Remove-Item $p -Recurse -Force }
}
New-Item -ItemType Directory -Force -Path "$repo\home", "$repo\local-ui-packages", "$repo\extras" | Out-Null

# --- home: settings, skills, plugins, presets --------------------------------
Copy-Item (Join-Path $DshHome 'settings.yaml') "$repo\home\settings.yaml" -Force -ErrorAction SilentlyContinue
Copy-Item (Join-Path $DshHome 'skills') "$repo\home\skills" -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item (Join-Path $DshHome 'plugins') "$repo\home\plugins" -Recurse -Force -ErrorAction SilentlyContinue
$presets = Join-Path $DshHome '.agent-presets'
if (Test-Path $presets) { Copy-Item $presets "$repo\home\.agent-presets" -Recurse -Force }

# --- profiles: manifests only ------------------------------------------------
foreach ($prof in 'web', 'headless') {
  $pf = Join-Path $DshHome "profiles\$prof"
  if (-not (Test-Path $pf)) { continue }
  New-Item -ItemType Directory -Force "$repo\home\profiles\$prof" | Out-Null
  foreach ($f in 'package.json', 'cordis.yml', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml') {
    Copy-Item (Join-Path $pf $f) "$repo\home\profiles\$prof\$f" -Force -ErrorAction SilentlyContinue
  }
}

# --- custom browser UI bundles ----------------------------------------------
$uiSrc = Join-Path $DshHome 'profiles\node_modules'
foreach ($n in 'dsh-agent-team-dashboard', 'dsh-code-workspace-ui', 'dsh-voice-input-ui', 'dsh-turn-beep-ui') {
  $from = Join-Path $uiSrc $n
  if (Test-Path $from) { Copy-Item $from "$repo\local-ui-packages\$n" -Recurse -Force }
}

# --- extras: browser CDP helper ---------------------------------------------
$helper = Join-Path $env:USERPROFILE 'dsh-plugins\dsh-browser'
if (Test-Path $helper) { Copy-Item $helper "$repo\extras\dsh-browser" -Recurse -Force }

# --- redact token-shaped strings ---------------------------------------------
$secretPatterns = @(
  @{ Pat = 'github_pat_[A-Za-z0-9_]{10,}'; Rep = 'YOUR_GITHUB_MCP_PAT' },
  @{ Pat = 'ghp_[A-Za-z0-9]{20,}';          Rep = 'YOUR_GITHUB_PAT' },
  @{ Pat = 'gho_[A-Za-z0-9]{20,}';          Rep = 'YOUR_GITHUB_OAUTH' },
  @{ Pat = 'rnd_[A-Za-z0-9]{15,}';          Rep = 'YOUR_RENDER_MCP_TOKEN' },
  @{ Pat = 'nfp_[A-Za-z0-9]{15,}';          Rep = 'YOUR_NETLIFY_PAT' },
  @{ Pat = 'sk-[A-Za-z0-9_-]{20,}';         Rep = 'YOUR_API_KEY' }
)
function Protect-File([string]$src, [string]$dest) {
  if (-not (Test-Path $src)) { return }
  $t = [System.IO.File]::ReadAllText($src)
  foreach ($p in $secretPatterns) { $t = $t -replace $p.Pat, $p.Rep }
  [System.IO.File]::WriteAllText($dest, $t, [System.Text.UTF8Encoding]::new($false))
}
Protect-File (Join-Path $DshHome 'cordis.patch.yml') "$repo\home\cordis.patch.yml"
Protect-File (Join-Path $DshHome 'settings.yaml') "$repo\home\settings.yaml"

# --- secret scan (abort if anything token-shaped is still present) -----------
$hits = Get-ChildItem $repo -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch '\\\.git\\' } |
  Select-String -Pattern 'github_pat_[A-Za-z0-9_]{10,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|rnd_[A-Za-z0-9]{15,}|nfp_[A-Za-z0-9]{15,}|sk-[A-Za-z0-9_-]{20,}' -ErrorAction SilentlyContinue
if ($hits) {
  $hits | ForEach-Object { Write-Host "  $($_.Path):$($_.LineNumber)" }
  throw 'Aborting: token-shaped strings remain in the repo. Fix or redact them before pushing.'
}

if (-not (git -C $repo rev-parse --is-inside-work-tree 2>$null)) { throw "Not a git repo: $repo" }

git -C $repo add -A
$st = git -C $repo status --porcelain
if (-not $st) { Write-Info 'No changes to snapshot.'; return }

$msg = if ($Message) { $Message } else { 'sync: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm') }
git -C $repo commit -m $msg

if (-not $NoPush) {
  git -C $repo push origin main
  Write-Info "Pushed to origin/main: $msg"
} else {
  Write-Info "Committed locally (-NoPush): $msg"
}
