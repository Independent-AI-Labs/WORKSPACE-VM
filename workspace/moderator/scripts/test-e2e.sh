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

shopt -s nullglob
files=(tests/e2e/*.test.ts)
if [[ ${#files[@]} -eq 0 ]]; then
    echo "moderator e2e: no e2e test files found in $(pwd)/tests/e2e" >&2
    exit 1
fi

exec node --experimental-strip-types --experimental-transform-types --import ./tests/register-ts.mjs --test --test-concurrency=1 "${files[@]}"
