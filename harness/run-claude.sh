#!/bin/bash
# Runs the Claude Haiku rows of results/assignment.csv, one fresh agent per run.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SANDBOX_ROOT="${SANDBOX_ROOT:?set SANDBOX_ROOT}"
tail -n +2 "$ROOT/results/assignment.csv" | while IFS=, read -r run model provider condition; do
  [ "$provider" = claude ] || continue
  cd "$SANDBOX_ROOT/$run"
  claude -p "$(cat "$ROOT/runs/$run.prompt.txt")" --model "$model" \
    --tools "Bash,Read,Glob,Grep" --permission-mode bypassPermissions \
    --strict-mcp-config --setting-sources "" --disable-slash-commands \
    --no-session-persistence --output-format stream-json --verbose \
    > "$ROOT/runs/$run/transcript.jsonl" 2> "$ROOT/runs/$run/stderr.txt" < /dev/null
  echo "$run exit $?"
  jq -r 'select(.type=="result") | .result' "$ROOT/runs/$run/transcript.jsonl" > "$ROOT/runs/$run/final.txt"
done
