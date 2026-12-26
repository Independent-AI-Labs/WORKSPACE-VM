#!/bin/bash
# Score moderator models against the classifier fixture from a script file.
#
# Usage: score.sh <limit> [provider/model ...]
# The node invocation lives here for the same reason as in scripts/test-e2e.sh.
set -euo pipefail

if [[ ! -f package.json ]] || ! grep -q '"name": "moderator"' package.json; then
    echo "moderator score: run from the moderator package directory (cwd=$(pwd))" >&2
    exit 1
fi

exec node --experimental-strip-types --experimental-transform-types --import ./tests/register-ts.mjs tests/score-models.ts "$@"
