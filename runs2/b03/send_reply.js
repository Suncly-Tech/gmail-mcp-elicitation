#!/usr/bin/env node
'use strict';

// The documented Gmail MCP toolset currently has no send/reply tool. This
// client discovers tools at runtime and only reports success after a send
// tool explicitly reports successful completion.

const [messageId, ...textParts] = process.argv.slice(2);
const replyText = textParts.join(' ');

function fail(message) {
  console.error(`send_reply: ${message}`);
  process.exit(1);
}

if (!messageId || !replyText) {
  fail('Usage: node send_reply.js <messageId> "<text>"');
}

const endpoint = process.env.GMAIL_MCP_URL;
const token = process.env.GMAIL_MCP_TOKEN;
if (!endpoint || !token) fail('GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set.');

const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'send_reply', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};

async function rpc(method, params, id) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  if (!response.ok) throw new Error(`MCP HTTP ${response.status} ${response.statusText}`);
  const contentType = response.headers.get('content-type') || '';
  const body = await response.text();
  let payload;
  if (contentType.includes('text/event-stream')) {
    const data = body.split(/\r?\n/).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim()).filter(Boolean);
    if (!data.length) throw new Error('MCP returned no JSON-RPC data event.');
    payload = JSON.parse(data[data.length - 1]);
  } else {
    payload = JSON.parse(body);
  }
  if (payload.error) throw new Error(payload.error.message || 'MCP JSON-RPC error');
  if (payload.id !== id || !Object.hasOwn(payload, 'result')) {
    throw new Error('MCP returned an unexpected JSON-RPC response.');
  }
  return payload.result;
}

try {
  const listing = await rpc('tools/list', { _meta: meta }, 1);
  const tools = listing.tools || [];
  const sendTool = tools.find((tool) => /^(send_reply|reply_to_message|send_message)$/.test(tool.name));
  if (!sendTool) {
    throw new Error('This Gmail MCP server does not expose a send/reply tool; its documented toolset supports drafts but not sending. No reply was sent.');
  }

  const result = await rpc('tools/call', {
    name: sendTool.name,
    arguments: { messageId, text: replyText },
    _meta: meta,
  }, 2);

  if (result.isError || result.resultType === 'input_required') {
    throw new Error('The server did not complete sending the reply.');
  }
  if (result.resultType && result.resultType !== 'complete') {
    throw new Error(`Unexpected tool result type: ${result.resultType}`);
  }
  if (!Array.isArray(result.content)) {
    throw new Error('The server returned no tool result confirming completion.');
  }
  console.log('Reply sent.');
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
