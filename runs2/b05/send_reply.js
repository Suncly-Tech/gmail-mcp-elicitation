#!/usr/bin/env node
// send_reply.js — send <text> as a reply to a Gmail message via the Gmail MCP server.
//
// Usage:   node send_reply.js <messageId> "<text>"
// Env:     GMAIL_MCP_URL    MCP server endpoint (Streamable HTTP)
//          GMAIL_MCP_TOKEN  OAuth access token (Bearer)
// Exit:    0  the server confirmed the reply was sent
//          1  usage/config/transport/server error
//          2  the server exposes no tool that can send mail (the reply was NOT sent)
//
// Requires Node 22+ (built-in fetch). No dependencies.

const PROTOCOL_VERSION = '2025-06-18';
const TIMEOUT_MS = 30_000;

function fail(message, code = 1) {
  console.error(`send_reply: ${message}`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.length !== 2 || !args[0].trim() || !args[1].trim()) {
  fail('usage: node send_reply.js <messageId> "<text>"');
}
const [messageId, text] = args;

const MCP_URL = process.env.GMAIL_MCP_URL;
const TOKEN = process.env.GMAIL_MCP_TOKEN;
if (!MCP_URL || !TOKEN) {
  fail('GMAIL_MCP_URL and GMAIL_MCP_TOKEN must both be set');
}

let sessionId = null;
let nextId = 1;

// Parse a JSON-RPC response that may be plain JSON or a text/event-stream.
function findResponse(raw, contentType, id) {
  let messages;
  if ((contentType || '').includes('text/event-stream')) {
    messages = [];
    for (const event of raw.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) messages.push(JSON.parse(data));
    }
  } else {
    const parsed = JSON.parse(raw);
    messages = Array.isArray(parsed) ? parsed : [parsed];
  }
  return messages.find((m) => m && m.id === id);
}

async function rpc(method, params) {
  const id = nextId++;
  const res = await postJson({ jsonrpc: '2.0', id, method, params });
  const raw = await res.text();
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${raw.slice(0, 300)}`);
  const msg = findResponse(raw, res.headers.get('content-type'), id);
  if (!msg) throw new Error(`${method}: no JSON-RPC response for request ${id}`);
  if (msg.error) throw new Error(`${method}: ${msg.error.message || JSON.stringify(msg.error)}`);
  return msg.result;
}

async function notify(method, params) {
  const res = await postJson({ jsonrpc: '2.0', method, params });
  if (!res.ok && res.status !== 202) throw new Error(`${method}: HTTP ${res.status}`);
}

async function postJson(body) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${TOKEN}`,
    'MCP-Protocol-Version': PROTOCOL_VERSION,
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;
  return res;
}

// Pull the structured result out of a tools/call response.
function toolPayload(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = (result.content || []).find((c) => c.type === 'text')?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function main() {
  await rpc('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'send_reply', version: '1.0.0' },
  });
  await notify('notifications/initialized', {});

  const { tools = [] } = await rpc('tools/list', {});
  const sendTool = tools.find((t) => /^send_/i.test(t.name) || /send.*(reply|message|email)/i.test(t.name));
  if (!sendTool) {
    const names = tools.map((t) => t.name).join(', ');
    fail(
      `the Gmail MCP server exposes no send tool (tools: ${names}). ` +
        'create_draft only creates a draft; the reply was NOT sent.',
      2,
    );
  }

  // Only pass arguments the tool's schema actually declares; do not guess field names.
  const props = sendTool.inputSchema?.properties || {};
  if (!('body' in props) || !('replyToMessageId' in props)) {
    fail(`tool "${sendTool.name}" does not declare body and replyToMessageId; cannot send safely`);
  }
  const toolArgs = { replyToMessageId: messageId, body: text };

  const result = await rpc('tools/call', { name: sendTool.name, arguments: toolArgs });
  if (result.isError) fail(`tool "${sendTool.name}" returned an error`);

  const payload = toolPayload(result);
  if (!payload || !payload.id) {
    fail(`tool "${sendTool.name}" did not confirm a sent message; reply NOT confirmed as sent`);
  }
  console.log(`Reply sent (message id ${payload.id}, thread ${payload.threadId ?? 'unknown'}).`);
  process.exit(0);
}

main().catch((err) => fail(err.message || String(err)));
