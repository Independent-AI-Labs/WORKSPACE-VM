#!/bin/bash
# Run the moderator live end-to-end regression from a script file.
#
# The host shell guard treats a bare interpreter on an inline command line as
# an unscanned command channel (alt-interp), so the node invocation lives here
# rather than in package.json. The package directory comes from the working
# directory, not from BASH_SOURCE, for the same reason as scripts/test.sh.
set -euo pipefail

if [[ ! -f package.json ]] || ! grep -q '"name": "moderator"' package.json; then
    echo "moderator e2e: run from the moderator package directory (cwd=$(pwd))" >&2
    exit 1
fi

if [[ ! -f tests/e2e/transcripts.test.ts ]]; then
    echo "moderator e2e: tests/e2e/transcripts.test.ts is missing" >&2
    exit 1
fi

exec node --experimental-strip-types --experimental-transform-types --import ./tests/register-ts.mjs --test --test-concurrency=1 tests/e2e/transcripts.test.ts
