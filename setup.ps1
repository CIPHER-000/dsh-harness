#Requires -Version 5.1
<#
  Restore the DSH harness home from this backup repository.

  Usage:
    powershell -ExecutionPolicy Bypass -File .\setup.ps1
    powershell -ExecutionPolicy Bypass -File .\setup.ps1 -InstallDsh -WithDshBrowser

  Optional token substitution (set BEFORE running):
    $env:GITHUB_MCP_PAT    = 'github_pat_...'
    $env:RENDER_MCP_TOKEN  = 'rnd_...'
    $env:NETLIFY_PAT       = 'nfp_...'
#>
param(
  [string]$RepoRoot = $PSScriptRoot,
  [string]$DshHome = "$env:USERPROFILE\.dsh",
  [switch]$InstallDsh,
  [switch]$WithDshBrowser
)

$ErrorActionPreference = 'Stop'

function Write-Info([string]$m) { Write-Host "[setup] $m" -ForegroundColor Cyan }
function Save-Backup([string]$path) {
  if (Test-Path $path) {
    $bak = "$path.bak-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
    Copy-Item $path $bak -Force
    Write-Info "Backed up existing file -> $bak"
  }
}

if (-not (Test-Path $RepoRoot)) { throw "RepoRoot not found: $RepoRoot" }
$ver = (Get-Content (Join-Path $RepoRoot 'VERSION') -ErrorAction Stop | Select-Object -First 1).Trim()

Write-Info "Restoring into: $DshHome (dsh version pin: $ver)"

if ($InstallDsh) {
  Write-Info "Installing @deepseek-ai/dsh@$ver globally..."
  npm install -g "@deepseek-ai/dsh@$ver"
}

# 1. DSH home payload
New-Item -ItemType Directory -Force -Path $DshHome | Out-Null
Save-Backup (Join-Path $DshHome 'cordis.patch.yml')
Save-Backup (Join-Path $DshHome 'settings.yaml')
Copy-Item (Join-Path $RepoRoot 'home\*') $DshHome -Recurse -Force
Write-Info "Copied home payload."

# 2. Custom browser bundles -> profile node_modules
$uiSrc = Join-Path $RepoRoot 'local-ui-packages'
if (Test-Path $uiSrc) {
  $uiDest = Join-Path $DshHome 'profiles\node_modules'
  New-Item -ItemType Directory -Force -Path $uiDest | Out-Null
  Copy-Item (Join-Path $uiSrc '*') $uiDest -Recurse -Force
  Write-Info "Copied local UI packages into $uiDest"
}

# 3. Optional CDP helper
if ($WithDshBrowser) {
  $plugDest = Join-Path $env:USERPROFILE 'dsh-plugins\dsh-browser'
  New-Item -ItemType Directory -Force -Path (Split-Path $plugDest) | Out-Null
  Copy-Item (Join-Path $RepoRoot 'extras\dsh-browser') $plugDest -Recurse -Force
  Write-Info "Copied extras/dsh-browser -> $plugDest"
}

# 4. Rewrite absolute C:\Users\USER paths to this machine's home
$hp = $env:USERPROFILE
$hpFwd = $hp.Replace('\', '/')
Get-ChildItem $DshHome -Recurse -Include '*.yml', '*.yaml' -File -ErrorAction SilentlyContinue | ForEach-Object {
  $c = [System.IO.File]::ReadAllText($_.FullName)
  $c2 = $c.Replace('C:\Users\USER', $hp).Replace('C:/Users/USER', $hpFwd)
  if ($c2 -ne $c) {
    [System.IO.File]::WriteAllText($_.FullName, $c2, [System.Text.UTF8Encoding]::new($false))
    Write-Info ("Rewrote paths in " + $_.FullName.Substring($DshHome.Length + 1))
  }
}

# 5. Token substitution from env vars (optional; you can also edit the file directly)
$patchPath = Join-Path $DshHome 'cordis.patch.yml'
if (Test-Path $patchPath) {
  $pc = [System.IO.File]::ReadAllText($patchPath)
  if ($env:GITHUB_MCP_PAT) { $pc = $pc.Replace('YOUR_GITHUB_MCP_PAT', $env:GITHUB_MCP_PAT) }
  if ($env:RENDER_MCP_TOKEN) { $pc = $pc.Replace('YOUR_RENDER_MCP_TOKEN', $env:RENDER_MCP_TOKEN) }
  if ($env:NETLIFY_PAT) { $pc = $pc.Replace('YOUR_NETLIFY_PAT', $env:NETLIFY_PAT) }
  [System.IO.File]::WriteAllText($patchPath, $pc, [System.Text.UTF8Encoding]::new($false))
  if ($pc -match 'YOUR_GITHUB_MCP_PAT|YOUR_RENDER_MCP_TOKEN|YOUR_NETLIFY_PAT') {
    Write-Warning "cordis.patch.yml still contains token placeholders. Edit $patchPath and paste real values (or set GITHUB_MCP_PAT / RENDER_MCP_TOKEN / NETLIFY_PAT and re-run)."
  }
}

# 6. Profile dependencies
$profWeb = Join-Path $DshHome 'profiles\web'
if ((Test-Path (Join-Path $profWeb 'package.json')) -and -not (Test-Path (Join-Path $profWeb 'node_modules'))) {
  Write-Info "Installing web profile dependencies..."
  Push-Location $profWeb
  try {
    if (Get-Command pnpm -ErrorAction SilentlyContinue) {
      pnpm install
    } else {
      Write-Warning "pnpm not found - run 'pnpm install' (or 'npm install') in $profWeb manually."
    }
  } finally { Pop-Location }
} elseif (Test-Path (Join-Path $profWeb 'node_modules')) {
  Write-Info "web profile node_modules already present - skipping install (run 'pnpm install' there if needed)."
}

Write-Info "Done."
Write-Host ''
Write-Host 'Next steps:'
Write-Host '  1. Set provider API keys used by ~/.dsh/settings.yaml:'
Write-Host '       $env:DEEPSEEK_API_KEY=...; $env:OPENCODE_GO_API_KEY=...; $env:OPENROUTER_API_KEY=...; $env:LOCAL_DEEPSEEK_API_KEY=...'
Write-Host '  2. If cordis.patch.yml still has YOUR_* placeholders, paste the MCP tokens.'
Write-Host '  3. Start the GUI:  dsh web   (open http://127.0.0.1:3080)'
