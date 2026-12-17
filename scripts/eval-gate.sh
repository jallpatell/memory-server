#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> Typechecking @memory/eval"
./node_modules/.bin/tsc -p packages/eval/tsconfig.json --noEmit

echo "==> Running @memory/eval unit & CI benchmark tests"
./node_modules/.bin/vitest run --root packages/eval

OUT_DIR="${EVAL_OUT_DIR:-$ROOT_DIR/packages/eval/.eval-results/ci-gate}"
echo "==> Running deterministic offline eval gate (output: $OUT_DIR)"
./node_modules/.bin/tsx packages/eval/src/cli.ts gate --mode offline --out "$OUT_DIR"

echo "==> Eval gate passed"
