#!/usr/bin/env bash
set -euo pipefail

# Use the same path, ownership and cleanup checks as the Node entry point.
exec node "$(dirname -- "${BASH_SOURCE[0]}")/worktree-create.mjs" "$@"
