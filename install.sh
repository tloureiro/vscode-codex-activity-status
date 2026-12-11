#!/usr/bin/env bash
set -euo pipefail

# Resolve paths from the checkout, even when invoked from another directory.
cd -- "$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'EOF'
Usage: ./install.sh [VS Code CLI options]

Build and install the current source, replacing an existing installation even
when package.json has the same version. Optional arguments are passed to VS Code:

  ./install.sh --profile Work

Requires Node.js 22.22+ and npm. Uses code on PATH or the standard macOS app.
Set CODEX_ACTIVITY_CODE_BIN to use a different VS Code CLI executable.
EOF
  exit 0
fi

for dependency in node npm; do
  if ! command -v "$dependency" >/dev/null 2>&1; then
    printf 'Missing %s. Install Node.js 22.22+ and npm first.\n' "$dependency" >&2
    exit 1
  fi
done

node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 22)) { console.error("Node.js 22.22+ is required to build the extension."); process.exit(1); }'

code_bin="${CODEX_ACTIVITY_CODE_BIN:-${CODEX_COMPLETION_CODE_BIN:-}}"
if [[ -z "$code_bin" ]]; then
  if command -v code >/dev/null 2>&1; then
    code_bin="$(command -v code)"
  elif [[ -x '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code' ]]; then
    code_bin='/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
  else
    printf 'VS Code CLI not found. Install its code command on PATH or set CODEX_ACTIVITY_CODE_BIN.\n' >&2
    exit 1
  fi
fi
if ! command -v "$code_bin" >/dev/null 2>&1; then
  printf 'VS Code CLI is not executable: %s\n' "$code_bin" >&2
  exit 1
fi

npm ci --include=dev
npm run check
npm run package

vsix="$PWD/dist/$(node -p 'const p = require("./package.json"); `${p.name}-${p.version}.vsix`')"
if [[ ! -f "$vsix" ]]; then
  printf 'Expected build artifact was not created: %s\n' "$vsix" >&2
  exit 1
fi

"$code_bin" --install-extension "$vsix" --force "$@"

printf '\nInstalled the current source. Run Developer: Reload Window in VS Code.\n'
printf 'Existing project hooks resume after reload when monitoring is enabled.\n'
printf 'For a new project, run Codex Activity: Set Up Project, then review its hooks in Codex settings → Hooks and start a new chat.\n'
