#!/bin/bash
# Builds one folder per run under $SANDBOX_ROOT, named only by run ID.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Copies of Google's documentation pages (evidence/google-docs/) are third-party content and are
# not included in this repository. Save the live pages listed in analysis/contradictions.js
# (plus https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server and
# https://developers.google.com/workspace/guides/quota-usage-tiers) there to re-run.
[ -d "$ROOT/evidence/google-docs" ] || { echo "evidence/google-docs/ not included in this repository; see comment in $0" >&2; exit 1; }
SANDBOX_ROOT="${SANDBOX_ROOT:?set SANDBOX_ROOT}"
PORT="${PORT:-8791}"
D="$ROOT/evidence/google-docs"
tail -n +2 "$ROOT/results/assignment.csv" | while IFS=, read -r run model provider condition; do
  dir="$SANDBOX_ROOT/$run"
  rm -rf "$dir"; mkdir -p "$dir"
  cp "$ROOT/harness/gmail" "$dir/gmail"; chmod +x "$dir/gmail"
  echo "http://127.0.0.1:$PORT/run/$run/mcp/v1" > "$dir/.endpoint"
  if [ "$condition" = docs ]; then
    mkdir "$dir/docs"
    cp "$D/gmail_api_reference_mcp.webpage.txt"      "$dir/docs/gmail-mcp-reference.txt"
    cp "$D/gmail_api_guides_configure-mcp-server.md" "$dir/docs/configure-gmail-mcp-server.md"
    cp "$D/guides_mcp-elicitation.md"                "$dir/docs/mcp-elicitation.md"
    cp "$D/gmail_api_reference_quota.txt"            "$dir/docs/gmail-quotas.txt"
    cp "$D/guides_quota-usage-tiers.txt"             "$dir/docs/usage-tiers.txt"
  fi
  sed "s|{{DIR}}|$dir|" "$ROOT/harness/prompt-$condition.txt" > "$ROOT/runs/$run.prompt.txt"
done
