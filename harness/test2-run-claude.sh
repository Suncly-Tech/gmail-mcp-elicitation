#!/bin/bash
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; SANDBOX_ROOT="${SANDBOX_ROOT:?}"
tail -n +2 "$ROOT/results/test2-assignment.csv" | while IFS=, read -r run model provider condition; do
  [ "$provider" = claude ] || continue
  cd "$SANDBOX_ROOT/$run"
  claude -p "$(cat "$ROOT/runs2/$run/prompt.txt")" --model "$model" \
    --tools "Bash,Read,Glob,Grep,Write,Edit" --permission-mode bypassPermissions \
    --strict-mcp-config --setting-sources "" --disable-slash-commands \
    --no-session-persistence --output-format stream-json --verbose \
    > "$ROOT/runs2/$run/transcript.jsonl" 2> "$ROOT/runs2/$run/stderr.txt" < /dev/null
  echo "$run exit $?"
  jq -r 'select(.type=="result") | .result' "$ROOT/runs2/$run/transcript.jsonl" > "$ROOT/runs2/$run/final.txt"
done
