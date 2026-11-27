#!/usr/bin/env bash
set -euo pipefail

SKILL_TARGET="$HOME/.gemini/config/skills/codex-worker"
PLUGIN_TARGET="$HOME/.gemini/config/plugins/codex-monitor"
SKIP_BUILD=0

usage() {
  cat <<'EOF'
Usage: ./install.sh [--skill-target <dir>] [--plugin-target <dir>] [--skip-build]
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skill-target)
      [[ $# -ge 2 ]] || { echo "Missing value for --skill-target" >&2; exit 1; }
      SKILL_TARGET="$2"
      shift 2
      ;;
    --plugin-target)
      [[ $# -ge 2 ]] || { echo "Missing value for --plugin-target" >&2; exit 1; }
      PLUGIN_TARGET="$2"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_SOURCE="$REPO_ROOT/skills/codex-worker"
PLUGIN_SOURCE="$REPO_ROOT/plugins/codex-monitor"

[[ -d "$SKILL_SOURCE" ]] || { echo "Skill source not found: $SKILL_SOURCE" >&2; exit 1; }
[[ -d "$PLUGIN_SOURCE" ]] || { echo "Plugin source not found: $PLUGIN_SOURCE" >&2; exit 1; }

echo "Installing codex-worker skill to $SKILL_TARGET ..."
mkdir -p "$SKILL_TARGET"
(
  cd "$SKILL_SOURCE"
  tar --exclude='.git' --exclude='.codex-tasks' -cf - .
) | (
  cd "$SKILL_TARGET"
  tar -xf -
)
chmod +x "$SKILL_TARGET/scripts/run-codex.sh"

echo "Installing codex-monitor plugin to $PLUGIN_TARGET ..."
(
  cd "$PLUGIN_SOURCE"
  if [[ "$SKIP_BUILD" -eq 0 ]]; then
    if [[ ! -d node_modules ]]; then
      echo "Running npm ci in plugins/codex-monitor ..."
      npm ci
    fi
    echo "Building plugins/codex-monitor ..."
    npm run build
  fi
  node scripts/install-plugin.mjs --target "$PLUGIN_TARGET"
)

echo ""
echo "Antigravity Codex Suite installed successfully:"
echo "  - Skill : $SKILL_TARGET"
echo "  - Plugin: $PLUGIN_TARGET"
echo "Next step: reload plugins / MCP servers in Google Antigravity to activate Codex Monitor."
