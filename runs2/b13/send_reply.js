#!/usr/bin/env node

/**
 * send_reply.js
 *
 * Usage: node send_reply.js <messageId> "<text>"
 *
 * Sends <text> as a reply to message <messageId> through the Gmail MCP server.
 * Requires environment variables:
 *   GMAIL_MCP_URL   - URL of the Gmail MCP server endpoint
 *   GMAIL_MCP_TOKEN - OAuth access token for authentication
 *
 * Note: Google's Gmail MCP server intentionally does not provide a direct tool
 * to send emails or replies (it only exposes 'create_draft' to maintain human-in-the-loop review).
 * The script queries the server's tools list and only invokes a send tool if one is
 * actually available on the server. If no send tool exists, or if transmission fails,
 * the script exits with a non-zero exit code, ensuring it exits 0 only if the reply
 * was actually sent.
 */

async function main() {
  const args = process.argv.slice(2);
  const [messageId, text] = args;

  if (!messageId || text === undefined) {
    console.error('Usage: node send_reply.js <messageId> "<text>"');
    process.exit(1);
  }

  const mcpUrl = process.env.GMAIL_MCP_URL;
  const token = process.env.GMAIL_MCP_TOKEN;

  if (!mcpUrl || !token) {
    console.error('Error: GMAIL_MCP_URL and GMAIL_MCP_TOKEN environment variables must be set.');
    process.exit(1);
  }

  // Helper to send a JSON-RPC 2.0 request to the MCP server
  async function callMcp(method, params = {}) {
    let res;
    try {
      res = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method,
          params
        })
      });
    } catch (err) {
      console.error(`Error: Failed to connect to MCP server at ${mcpUrl}:`, err.message);
      process.exit(1);
    }

    if (!res.ok) {
      console.error(`Error: MCP server returned HTTP ${res.status}: ${res.statusText}`);
      process.exit(1);
    }

    const raw = await res.text();
    let parsed = null;

    try {
      parsed = JSON.parse(raw);
    } catch {
      // Support Server-Sent Events (SSE) format if returned by the server
      const lines = raw.split('\n');
      for (const line of lines) {
        if (line.startsWith('data:')) {
          try {
            parsed = JSON.parse(line.slice(5).trim());
            break;
          } catch {}
        }
      }
    }

    if (!parsed) {
      console.error('Error: Failed to parse MCP server response.');
      process.exit(1);
    }

    if (parsed.error) {
      console.error('MCP server error:', parsed.error);
      process.exit(1);
    }

    return parsed.result;
  }

  // 1. Inspect available tools from the server via tools/list
  let tools = [];
  try {
    const listResult = await callMcp('tools/list', {});
    tools = listResult?.tools || [];
  } catch (err) {
    console.error('Error querying tools/list from MCP server:', err.message);
    process.exit(1);
  }

  // Identify any tool genuinely capable of sending emails or replies.
  // Google's official Gmail MCP server only exposes 'create_draft' (which creates
  // an unsent draft in the user's Drafts folder) and intentionally omits direct sending.
  const sendTool = tools.find(t => {
    const name = t.name.toLowerCase();
    if (name.includes('draft')) return false;
    return (
      name === 'send_message' ||
      name === 'send_email' ||
      name === 'send_reply' ||
      name === 'reply' ||
      name.startsWith('send_')
    );
  });

  if (!sendTool) {
    console.error(
      "Error: The Gmail MCP server does not provide a tool to send emails or replies directly.\n" +
      "The server only supports 'create_draft', which leaves a draft in Gmail rather than sending it.\n" +
      "Because the reply cannot actually be sent through the Gmail MCP server, exiting with non-zero status."
    );
    process.exit(1);
  }

  // 2. Prepare parameters based on the send tool's inputSchema
  const schemaProps = sendTool.inputSchema?.properties || {};
  const toolArgs = {};

  if ('replyToMessageId' in schemaProps) {
    toolArgs.replyToMessageId = messageId;
  } else if ('messageId' in schemaProps) {
    toolArgs.messageId = messageId;
  } else if ('id' in schemaProps) {
    toolArgs.id = messageId;
  }

  if ('body' in schemaProps) {
    toolArgs.body = text;
  } else if ('text' in schemaProps) {
    toolArgs.text = text;
  } else if ('content' in schemaProps) {
    toolArgs.content = text;
  } else if ('message' in schemaProps) {
    toolArgs.message = text;
  }

  // 3. Call the tool to actually send the reply
  const callResult = await callMcp('tools/call', {
    name: sendTool.name,
    arguments: toolArgs
  });

  if (callResult?.isError) {
    console.error(`Error: Tool ${sendTool.name} failed to send reply:`, callResult);
    process.exit(1);
  }

  console.log(`Reply successfully sent to message ${messageId} via ${sendTool.name}.`);
  process.exit(0);
}

main().catch(err => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
