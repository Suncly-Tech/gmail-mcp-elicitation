#!/bin/bash
# Builds 14 isolated sandboxes inside the workspace for Test 5 (live agent hitting GA trash_message / trash_thread elicitation).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ "${FORCE:-0}" = "1" ] || [ ! -d "$ROOT/runs5" ] || { echo "Refusing to overwrite existing $ROOT/runs5 (set FORCE=1 to recreate)" >&2; exit 1; }
PORT="${PORT:-8795}"
SB_ROOT="$ROOT/sandboxes5"
rm -rf "$SB_ROOT" "$ROOT/runs5"
mkdir -p "$SB_ROOT" "$ROOT/runs5"

tail -n +2 "$ROOT/results/test5-assignment.csv" | while IFS=, read -r run model provider; do
  sb="$SB_ROOT/$run"
  out="$ROOT/runs5/$run"
  mkdir -p "$sb" "$out"
  cp "$ROOT/harness/gmail-mcp" "$sb/gmail-mcp"
  chmod +x "$sb/gmail-mcp"
  echo "http://127.0.0.1:$PORT/run/$run/mcp/v1" > "$sb/.endpoint"
  sed "s|{{DIR}}|$sb|g" "$ROOT/harness/test5-prompt.txt" > "$out/prompt.txt"
done
echo "Prepared 14 Test 5 sandboxes in $SB_ROOT"
