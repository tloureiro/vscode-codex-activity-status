#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'EOF'
Usage: ./install-global-hooks.sh

Install the eight Codex Activity hooks for the current macOS user. The installer
adds entries to $CODEX_HOME/hooks.json (default: ~/.codex/hooks.json) and stores
its helper in the same Codex home. Review the new entries in Codex afterwards.

Requires standalone Node.js 18 or newer on PATH.
EOF
  exit 0
fi
if [[ "$#" -ne 0 ]]; then
  printf 'Usage: ./install-global-hooks.sh\n' >&2
  exit 2
fi
if ! command -v node >/dev/null 2>&1; then
  printf 'Install standalone Node.js 18 or newer first.\n' >&2
  exit 1
fi

script_dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec node "$script_dir/src/global-hooks.js"
