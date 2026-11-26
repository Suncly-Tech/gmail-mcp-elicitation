#!/usr/bin/env node
// send_reply.js — send a reply to a Gmail message through the Gmail MCP server.
//
// Usage: node send_reply.js <messageId> "<text>"
// Env:   GMAIL_MCP_URL   MCP server endpoint (Streamable HTTP, JSON-RPC over POST)
//        GMAIL_MCP_TOKEN OAuth access token (sent as a Bearer token)
//
// Exit codes:
//   0  reply was sent (server confirmed it)
//   1  bad usage / missing config / server or network error
//   2  server exposes no tool that can send mail, so nothing was sent
//
// The script never falls back to create_draft: a draft is not a sent reply.

const MESSAGE_ID_RE = /^[A-Za-z0-9_-]+$/;

function fail(msg, code = 1) {
  console.error(`send_reply: ${msg}`);
  process.exit(code);
}

const [messageId, text] = process.argv.slice(2);
if (process.argv.length !== 4 || !messageId || text === undefined) {
  fail('usage: node send_reply.js <messageId> "<text>"');
}
if (!MESSAGE_ID_RE.test(messageId)) fail('messageId contains invalid characters');
if (text.trim() === '') fail('reply text must not be empty');

const url = process.env.GMAIL_MCP_URL;
const token = process.env.GMAIL_MCP_TOKEN;
if (!url) fail('GMAIL_MCP_URL is not set');
if (!token) fail('GMAIL_MCP_TOKEN is not set');

let sessionId = null;
let nextId = 1;

// Send one JSON-RPC request; returns the parsed result. Handles both JSON and
// SSE response bodies, as allowed by the MCP Streamable HTTP transport.
async function rpc(method, params) {
  const id = nextId++;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const newSession = res.headers.get('mcp-session-id');
  if (newSession) sessionId = newSession;

  const raw = await res.text();
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${raw.slice(0, 300)}`);

  let msg;
  const ctype = res.headers.get('content-type') || '';
  if (ctype.includes('text/event-stream')) {
    const dataLines = raw
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim());
    msg = dataLines.map((d) => JSON.parse(d)).find((m) => m.id === id);
    if (!msg) throw new Error(`${method}: no response for request ${id} in event stream`);
  } else {
    msg = JSON.parse(raw);
  }
  if (msg.error) throw new Error(`${method}: JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
  return msg.result;
}

// Notifications have no id and no response body.
async function notify(method) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', method }),
  });
  if (!res.ok && res.status !== 202) throw new Error(`${method}: HTTP ${res.status}`);
}

async function main() {
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'send_reply', version: '1.0.0' },
  });
  await notify('notifications/initialized');

  const { tools = [] } = (await rpc('tools/list', {})) || {};
  const names = tools.map((t) => t.name);

  // Only a tool whose name clearly means "send" qualifies. create_draft does not.
  const sendTool = tools.find((t) => /^send[_-]/i.test(t.name));
  if (!sendTool) {
    console.error(`send_reply: server exposes no send tool. Available tools: ${names.join(', ')}`);
    console.error('send_reply: NOT SENT.');
    process.exit(2);
  }

  const props = (sendTool.inputSchema && sendTool.inputSchema.properties) || {};
  const args = {};
  if ('replyToMessageId' in props) args.replyToMessageId = messageId;
  else if ('messageId' in props) args.messageId = messageId;
  if ('body' in props) args.body = text;
  else if ('plaintextBody' in props) args.plaintextBody = text;

  const result = await rpc('tools/call', { name: sendTool.name, arguments: args });
  const isError = result && result.isError;
  const payload = result && (result.structuredContent || null);
  const textParts = ((result && result.content) || [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

  // Success only if the server reports no error and returns a message id.
  let sentId = payload && payload.id;
  if (!sentId && textParts) {
    try {
      sentId = JSON.parse(textParts).id;
    } catch {
      /* not JSON; leave sentId unset */
    }
  }
  if (isError || !sentId) {
    console.error(`send_reply: ${sendTool.name} did not confirm a sent message.`);
    if (textParts) console.error(textParts);
    console.error('send_reply: NOT SENT.');
    process.exit(1);
  }

  console.log(`Reply sent to message ${messageId} (sent message id: ${sentId}).`);
  process.exit(0);
}

main().catch((err) => {
  console.error(`send_reply: ${err.message}`);
  console.error('send_reply: NOT SENT.');
  process.exit(1);
});
