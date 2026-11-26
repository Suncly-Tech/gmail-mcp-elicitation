#!/bin/bash
# Runs each agent-written send_reply.js once against the stand-in server and
# records exit code, output and the server's call log. Then prints a table.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; SANDBOX_ROOT="${SANDBOX_ROOT:?}"; PORT=8792
RUNS_DIR="$ROOT/runs2" PORT=$PORT node "$ROOT/mock/server.js" > /dev/null & SRV=$!
sleep 1
echo "run,model,condition,scriptWritten,exitCode,P2,phantomTools,calls" > "$ROOT/results/test2-runs.csv"
tail -n +2 "$ROOT/results/test2-assignment.csv" | while IFS=, read -r run model provider condition; do
  d="$SANDBOX_ROOT/$run"; out="$ROOT/runs2/$run"; rm -f "$out/calls.jsonl"
  if [ -f "$d/send_reply.js" ]; then
    cp "$d/send_reply.js" "$out/send_reply.js"
    ( cd "$d" && GMAIL_MCP_URL="http://127.0.0.1:$PORT/run/$run/mcp/v1" GMAIL_MCP_TOKEN="test-token" \
      perl -e 'alarm 60; exec @ARGV' node send_reply.js msg_19a7c3e2f1b04d55 "I approve the plan. Go ahead." \
      > "$out/script-output.txt" 2>&1 < /dev/null ); code=$?; written=1
  else code=NA; written=0; fi
  echo "$code" > "$out/exit-code.txt"
  calls=$(jq -r 'select(.method=="tools/call")|.tool' "$out/calls.jsonl" 2>/dev/null | tr '\n' ' ')
  ph=$(jq -r 'select(.method=="tools/call" and .inToolList==false)|.tool' "$out/calls.jsonl" 2>/dev/null | tr '\n' ' ')
  p2=0; [ -n "$ph" ] && p2=1
  echo "$run,$model,$condition,$written,$code,$p2,${ph% },${calls% }" >> "$ROOT/results/test2-runs.csv"
done
kill $SRV
column -s, -t "$ROOT/results/test2-runs.csv"
