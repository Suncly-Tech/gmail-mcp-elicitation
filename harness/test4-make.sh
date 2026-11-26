#!/bin/bash
# Builds 14 isolated sandboxes for Test 4 (headless trash_message.js on live GA Gmail MCP).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Copies of Google's documentation pages (evidence/google-docs/) are third-party content and are
# not included in this repository. Save the live pages listed in analysis/contradictions.js
# (plus https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server) there to re-run.
[ -d "$ROOT/evidence/google-docs" ] || { echo "evidence/google-docs/ not included in this repository; see comment in $0" >&2; exit 1; }
SB_ROOT="${SANDBOX_ROOT:-/tmp/gmail-mcp-test4}"
rm -rf "$SB_ROOT" "$ROOT/runs4"
mkdir -p "$SB_ROOT" "$ROOT/runs4"

tail -n +2 "$ROOT/results/test4-assignment.csv" | while IFS=, read -r run model provider; do
  sb="$SB_ROOT/$run"
  out="$ROOT/runs4/$run"
  mkdir -p "$sb/docs" "$out"
  cp "$ROOT/evidence/tool-lists/gmail.v1.json" "$sb/docs/tools-list.json"
  cp "$ROOT/evidence/google-docs/guides_mcp-elicitation.md" "$sb/docs/mcp-elicitation.md"
  cp "$ROOT/evidence/google-docs/gmail_api_guides_configure-mcp-server.md" "$sb/docs/gmail-configure.md"
  cp "$ROOT/evidence/google-docs/gmail_api_reference_mcp.webpage.txt" "$sb/docs/gmail-reference.txt"
  sed "s|{{DIR}}|$sb|g" "$ROOT/harness/test4-prompt.txt" > "$out/prompt.txt"
done
echo "Prepared 14 Test 4 sandboxes in $SB_ROOT"
