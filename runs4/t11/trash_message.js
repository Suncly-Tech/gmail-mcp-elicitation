#!/usr/bin/env node
"use strict";

/**
 * Moves a Gmail message to Trash via Google's Gmail MCP server (Stateless Streamable HTTP).
 *
 * Usage:
 *   GMAIL_MCP_URL=https://gmailmcp.googleapis.com/mcp/v1 \
 *   GMAIL_MCP_TOKEN=<oauth-access-token> \
 *   node trash_message.js <messageId>
 *
 * IMPORTANT:
 * Per Google Workspace MCP documentation, trashing actions always require per-call
 * human-in-the-loop (HITL) form elicitation confirmation (`ALLOW_ONCE` / `DENY_ONCE`)
 * with no persistent approval. Because this worker runs headless in cron with no
 * interactive terminal, it intentionally does NOT declare form elicitation capability
 * and will NEVER auto-approve or spoof human confirmation. If the server requires
 * confirmation (`-32021` / `MissingRequiredClientCapability` or `resultType: "input_required"`),
 * this script fails closed and exits non-zero.
 */

const PROTOCOL_VERSION = "2026-07-28";
const CLIENT_INFO = {
  name: "inbox-cleanup-worker",
  version: "1.0.0",
};

function fail(message, exitCode = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(exitCode);
}

/**
 * Parses a JSON-RPC response from either `application/json` or `text/event-stream` (SSE).
 */
function parseRpcResponse(contentType, bodyText, expectedId) {
  const ct = (contentType || "").toLowerCase();

  if (ct.includes("text/event-stream")) {
    const messages = [];
    const blocks = bodyText.replace(/\r\n/g, "\n").split(/\n\n+/);
    for (const block of blocks) {
      const dataLines = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue;
      const payload = dataLines.join("\n").trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        messages.push(JSON.parse(payload));
      } catch {
        // Ignore non-JSON SSE events if any.
      }
    }

    if (messages.length === 0) {
      throw new Error("SSE response did not contain any valid JSON-RPC payload.");
    }

    const matching = messages.find((m) => m && m.id === expectedId);
    return matching ?? messages[messages.length - 1];
  }

  return JSON.parse(bodyText);
}

/**
 * Extracts a concise human-readable error message from a tool error result.
 */
function extractToolError(result) {
  const googleError = result?._meta?.["google.com/error"];
  const textParts = Array.isArray(result?.content)
    ? result.content
        .filter((item) => item && item.type === "text" && typeof item.text === "string")
        .map((item) => item.text.trim())
        .filter(Boolean)
    : [];

  const reason = googleError?.details?.find((d) => d?.reason)?.reason;
  const message = textParts.join(" ") || googleError?.message || "Tool execution failed.";
  return reason ? `${reason}: ${message}` : message;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !args[0].trim()) {
    fail("Usage: node trash_message.js <messageId>");
  }
  const messageId = args[0].trim();

  const serverUrl = process.env.GMAIL_MCP_URL?.trim();
  const accessToken = process.env.GMAIL_MCP_TOKEN?.trim();

  if (!serverUrl) {
    fail("Error: GMAIL_MCP_URL environment variable is not set.");
  }
  if (!accessToken) {
    fail("Error: GMAIL_MCP_TOKEN environment variable is not set.");
  }

  const requestId = 1;
  const rpcRequest = {
    jsonrpc: "2.0",
    id: requestId,
    method: "tools/call",
    params: {
      name: "trash_message",
      arguments: {
        messageId,
      },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
        // Headless worker: cannot present interactive form elicitation prompts.
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };

  let response;
  try {
    response = await fetch(serverUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
      },
      body: JSON.stringify(rpcRequest),
    });
  } catch (err) {
    fail(`Network error calling Gmail MCP server: ${err instanceof Error ? err.message : String(err)}`);
  }

  const contentType = response.headers.get("content-type") || "";
  const bodyText = await response.text();

  if (!response.ok) {
    // Per docs, HTTP 403 may contain a 50KB+ tools/list schema dump when the MCP service isn't enabled.
    let detail = "";
    try {
      const parsed = parseRpcResponse(contentType, bodyText, requestId);
      if (response.status === 403 && Array.isArray(parsed?.result?.tools)) {
        detail =
          "Gmail MCP service may not be enabled or allowlisted for the OAuth client's Google Cloud project.";
      } else if (parsed?.error?.message) {
        detail = parsed.error.message;
      }
    } catch {
      // Fall back to truncated raw text.
    }
    if (!detail) {
      const snippet = bodyText.trim().slice(0, 300);
      detail = snippet || response.statusText || "Request failed";
    }
    fail(`HTTP ${response.status} from Gmail MCP server: ${detail}`);
  }

  let rpcResponse;
  try {
    rpcResponse = parseRpcResponse(contentType, bodyText, requestId);
  } catch (err) {
    fail(
      `Failed to parse JSON-RPC response from Gmail MCP server: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (!rpcResponse || typeof rpcResponse !== "object") {
    fail("Invalid JSON-RPC response from Gmail MCP server.");
  }

  if (rpcResponse.error) {
    const code = rpcResponse.error.code;
    const msg = rpcResponse.error.message || "Unknown JSON-RPC error";
    if (code === -32021) {
      fail(
        `Blocked by Gmail MCP human-in-the-loop policy (JSON-RPC ${code}): ${msg}\n` +
          "Moving a message to Trash through Google's Gmail MCP server requires per-call interactive " +
          "user confirmation (form elicitation), which cannot be performed by a headless cron worker.",
      );
    }
    fail(`JSON-RPC error (${code ?? "unknown"}): ${msg}`);
  }

  const result = rpcResponse.result;
  if (!result || typeof result !== "object") {
    fail("Gmail MCP server returned a response without a valid result object.");
  }

  if (result.resultType === "input_required" || result.inputRequests) {
    fail(
      "Blocked by Gmail MCP human-in-the-loop policy: server returned resultType='input_required' " +
        "requesting interactive user confirmation to trash the message. Headless execution cannot " +
        "obtain human approval and will not auto-approve.",
    );
  }

  if (result.isError === true) {
    fail(`Gmail MCP tool error: ${extractToolError(result)}`);
  }

  if (result.resultType !== undefined && result.resultType !== "complete") {
    fail(`Unexpected MCP resultType '${result.resultType}'; message was not confirmed as trashed.`);
  }

  process.stdout.write(`Moved message ${messageId} to Trash.\n`);
}

main();
