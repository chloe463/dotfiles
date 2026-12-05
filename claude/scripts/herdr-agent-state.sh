#!/usr/bin/env bash
set -euo pipefail

readonly HERDR_HOOK="${HOME}/.claude/hooks/herdr-agent-state.sh"

# Installed by `herdr integration install claude`. Without it there is nothing
# to report; a hint printed here would not be seen, since Claude Code discards
# the stderr of a hook that exits 0.
if [[ -f "${HERDR_HOOK}" ]]; then
  bash "${HERDR_HOOK}" session
fi
