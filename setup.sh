#!/usr/bin/env bash
# Restore the DSH harness home from this backup repository (macOS / Linux).
# Usage: ./setup.sh
#
# Optional token substitution (set BEFORE running):
#   export GITHUB_MCP_PAT='github_pat_...'
#   export RENDER_MCP_TOKEN='rnd_...'
#   export NETLIFY_PAT='nfp_...'
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
VER="$(head -n1 "$REPO_ROOT/VERSION" | tr -d '[:space:]')"

echo "[setup] Restoring into $DSH_HOME (dsh version pin: $VER)"

if ! command -v dsh >/dev/null 2>&1; then
  echo "[setup] dsh not found on PATH. Install it with:"
  echo "        npm install -g @deepseek-ai/dsh@$VER"
fi

mkdir -p "$DSH_HOME"
if [ -f "$DSH_HOME/cordis.patch.yml" ]; then
  cp "$DSH_HOME/cordis.patch.yml" "$DSH_HOME/cordis.patch.yml.bak-$(date +%Y%m%d-%H%M%S)"
  echo "[setup] Backed up existing cordis.patch.yml"
fi
cp -R "$REPO_ROOT/home/." "$DSH_HOME/"

mkdir -p "$DSH_HOME/profiles/node_modules"
cp -R "$REPO_ROOT/local-ui-packages/." "$DSH_HOME/profiles/node_modules/"

# Rewrite the Windows home path baked into the YAML for this machine.
find "$DSH_HOME" -type f \( -name '*.yml' -o -name '*.yaml' \) -print0 | while IFS= read -r -d '' f; do
  sed -i.bak -e "s|C:\\\\Users\\\\USER|$HOME|g" -e "s|C:/Users/USER|$HOME|g" "$f" && rm -f "$f.bak"
done

# Token placeholders from env (optional).
PATCH="$DSH_HOME/cordis.patch.yml"
if [ -f "$PATCH" ]; then
  [ -n "${GITHUB_MCP_PAT:-}" ] && sed -i.bak "s|YOUR_GITHUB_MCP_PAT|$GITHUB_MCP_PAT|g" "$PATCH"
  [ -n "${RENDER_MCP_TOKEN:-}" ] && sed -i.bak "s|YOUR_RENDER_MCP_TOKEN|$RENDER_MCP_TOKEN|g" "$PATCH"
  [ -n "${NETLIFY_PAT:-}" ] && sed -i.bak "s|YOUR_NETLIFY_PAT|$NETLIFY_PAT|g" "$PATCH"
  rm -f "$PATCH.bak"
  if grep -qE 'YOUR_(GITHUB_MCP_PAT|RENDER_MCP_TOKEN|NETLIFY_PAT)' "$PATCH"; then
    echo "[setup] WARNING: cordis.patch.yml still has token placeholders - edit $PATCH"
  fi
fi

# Install web-profile dependencies if missing.
if [ -f "$DSH_HOME/profiles/web/package.json" ] && [ ! -d "$DSH_HOME/profiles/web/node_modules" ]; then
  echo "[setup] Installing web profile dependencies..."
  ( cd "$DSH_HOME/profiles/web" && { command -v pnpm >/dev/null 2>&1 && pnpm install || npm install; } )
fi

cat <<'EOF'

[setup] Done.

Next steps:
  1. export DEEPSEEK_API_KEY=... and any other provider keys from settings.yaml
     (OPENCODE_GO_API_KEY, OPENROUTER_API_KEY, LOCAL_DEEPSEEK_API_KEY).
  2. If the patch still has YOUR_* placeholders, edit ~/.dsh/cordis.patch.yml.
  3. dsh web   (open http://127.0.0.1:3080)
EOF
