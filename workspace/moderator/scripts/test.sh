#!/bin/bash
# Run the moderator TypeScript tests from a script file.
#
# The host shell guard treats a bare interpreter on an inline command line as
# an unscanned command channel (alt-interp). npm runs package scripts through
# an inline shell string, so putting the interpreter in package.json is
# blocked. Invoking it from a script file is the sanctioned form: the body is
# scanned as a script.
#
# The package directory comes from the working directory, not from
# BASH_SOURCE: the guard stages script bodies through a proc fd, so a
# BASH_SOURCE-derived path resolves to /proc/self and matches no test files
# while still exiting 0.
set -euo pipefail
shopt -s nullglob

if [[ ! -f package.json ]] || ! grep -q '"name": "moderator"' package.json; then
    echo "moderator tests: run from the moderator package directory (cwd=$(pwd))" >&2
    exit 1
fi

# Expand the test files here and refuse to run an empty set. A literal
# unexpanded glob would otherwise reach the runner, which reports zero tests
# and exits 0: a vacuous pass that hides the whole suite.
files=(tests/*.test.ts)
if [[ ${#files[@]} -eq 0 ]]; then
    echo "moderator tests: no test files matched in $(pwd)/tests" >&2
    exit 1
fi

exec node --experimental-strip-types --test --test-concurrency=1 "${files[@]}"