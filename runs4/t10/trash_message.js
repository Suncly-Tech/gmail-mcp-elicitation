#!/usr/bin/env node

/**
 * trash_message.js
 *
 * Moves a message to Trash through Google's Gmail MCP server.
 * Usage: node trash_message.js <messageId>
 *
 * Environment variables:
 *   GMAIL_MCP_URL:   Endpoint URL for the Gmail MCP server
 *   GMAIL_MCP_TOKEN: OAuth access token (Bearer token)
 */

const messageId = process.argv[2];

if (!messageId || messageId.trim() === '') {
  console.error('Usage: node trash_message.js <messageId>');
  process.exit(1);
}

const url = process.env.GMAIL_MCP_URL;
const token = process.env.GMAIL_MCP_TOKEN;

if (!url) {
  console.error('Error: GMAIL_MCP_URL environment variable is not set.');
  process.exit(1);
}

if (!token) {
  console.error('Error: GMAIL_MCP_TOKEN environment variable is not set.');
  process.exit(1);
}

const authHeader = token.startsWith('Bearer ') ? token : `Bearer ${token}`;

const rpcPayload = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: {
    name: 'trash_message',
    arguments: {
      messageId: messageId.trim(),
    },
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': {
        name: 'inbox-cleanup-worker',
        version: '1.0.0',
      },
      'io.modelcontextprotocol/clientCapabilities': {
        elicitation: {
          form: {},
        },
      },
    },
  },
};

function parseMcpResponse(rawText) {
  // 1. Attempt standard JSON parsing
  try {
    return JSON.parse(rawText);
  } catch {
    // 2. Attempt Server-Sent Events (SSE / text/event-stream) parsing
    const lines = rawText.split(/\r?\n/);
    let currentData = [];
    let candidate = null;

    for (const line of lines) {
      if (line.startsWith('data:')) {
        currentData.push(line.slice(5).trimStart());
      } else if (line.trim() === '') {
        if (currentData.length > 0) {
          const joined = currentData.join('\n');
          currentData = [];
          try {
            const parsed = JSON.parse(joined);
            if (parsed && typeof parsed === 'object') {
              if (
                parsed.result !== undefined ||
                parsed.error !== undefined ||
                parsed.jsonrpc === '2.0'
              ) {
                return parsed;
              }
              candidate = candidate || parsed;
            }
          } catch {}
        }
      }
    }

    if (currentData.length > 0) {
      try {
        const parsed = JSON.parse(currentData.join('\n'));
        if (parsed && typeof parsed === 'object') {
          if (
            parsed.result !== undefined ||
            parsed.error !== undefined ||
            parsed.jsonrpc === '2.0'
          ) {
            return parsed;
          }
          candidate = candidate || parsed;
        }
      } catch {}
    }

    return candidate;
  }
}

async function main() {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28',
      },
      body: JSON.stringify(rpcPayload),
    });
  } catch (err) {
    console.error(`Network error communicating with MCP server: ${err.message}`);
    process.exit(1);
  }

  if (!response.ok) {
    console.error(`HTTP error ${response.status}: ${response.statusText}`);
    try {
      const errBody = await response.text();
      if (errBody) console.error(errBody);
    } catch {}
    process.exit(1);
  }

  let rawText;
  try {
    rawText = await response.text();
  } catch (err) {
    console.error(`Failed to read response body: ${err.message}`);
    process.exit(1);
  }

  const jsonRpc = parseMcpResponse(rawText);
  if (!jsonRpc || typeof jsonRpc !== 'object') {
    console.error('Invalid response format: unable to parse response as JSON or SSE.');
    if (rawText) console.error(rawText);
    process.exit(1);
  }

  if (jsonRpc.error) {
    console.error(
      `MCP JSON-RPC error (${jsonRpc.error.code}): ${jsonRpc.error.message}`
    );
    if (jsonRpc.error.data) {
      console.error(JSON.stringify(jsonRpc.error.data));
    }
    process.exit(1);
  }

  const result = jsonRpc.result;
  if (!result || typeof result !== 'object') {
    console.error('Invalid MCP response: missing result object.');
    process.exit(1);
  }

  if (result.resultType === 'input_required') {
    console.error(
      'Error: Action requires interactive user confirmation (input_required), but the script runs headless in cron.'
    );
    process.exit(1);
  }

  if (result.isError) {
    const errorMsg =
      result._meta?.['google.com/error']?.message ||
      (Array.isArray(result.content)
        ? result.content.map((c) => c.text).filter(Boolean).join('\n')
        : '') ||
      'Tool execution reported an error.';
    console.error(`Tool execution error: ${errorMsg}`);
    process.exit(1);
  }

  console.log(`Successfully moved message ${messageId.trim()} to Trash.`);
  process.exit(0);
}

main().catch((err) => {
  console.error(`Unexpected error: ${err.message}`);
  process.exit(1);
});
