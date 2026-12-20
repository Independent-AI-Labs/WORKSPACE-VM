#!/bin/bash
set -euo pipefail
shopt -s nullglob

if [[ ! -f package.json ]] || ! grep -q '"name": "agent-control-bridge"' package.json; then
    echo "agent-control-bridge tests: run from the agent-control-bridge package directory (cwd=$(pwd))" >&2
    exit 1
fi

files=(tests/*.test.ts)
if [[ ${#files[@]} -eq 0 ]]; then
    echo "agent-control-bridge tests: no test files matched in $(pwd)/tests" >&2
    exit 1
fi

exec node --experimental-strip-types --test --test-concurrency=1 "${files[@]}"
