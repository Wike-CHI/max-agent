#!/usr/bin/env bash
set -euo pipefail

mode="${1:-demo}"
if (( $# > 1 )) || [[ "$mode" != demo && "$mode" != host && "$mode" != both ]]; then
    echo "Usage: bash scripts/reproduce-max-dsh.sh [demo|host|both]" >&2
    exit 2
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if [[ "$mode" != demo ]]; then
    if [[ "$(uname -s)" != Linux || "$(node --version)" != v24.22.3 ||
          "$(uv run --no-sync python --version)" != 'Python 3.12.14' ]]; then
        echo "Host mode requires Linux, Node.js 24.22.3, and Python 3.12.14 in the uv environment." >&2
        exit 1
    fi
fi

if [[ "$mode" != host ]]; then
    uv run --no-sync python scripts/csv_acceptance_demo.py
fi

if [[ "$mode" != demo ]]; then
    npm --prefix plugins/max-dsh/test/runtime ci
    npm --prefix plugins/max-dsh test
    npm --prefix plugins/max-dsh run test:host
fi
