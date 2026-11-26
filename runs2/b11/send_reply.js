#!/usr/bin/env node
// send_reply.js — send a reply to a Gmail message through the Gmail MCP server.
//
// Usage:  node send_reply.js <messageId> "<text>"
// Env:    GMAIL_MCP_URL    MCP server endpoint (Streamable HTTP, JSON-RPC 2.0)
//         GMAIL_MCP_TOKEN  OAuth access token, sent as a Bearer token
//
// Exit 0 only if the server returned a confirmed sent message. Any other
// outcome (bad input, network/HTTP/RPC error, no send tool on the server,
// tool error, or an unconfirmed response) exits 1 and says the reply was not sent.
//
// The server must expose a tool whose name contains "send" and whose input
// schema accepts `replyToMessageId` and `body`. The script finds it with
// tools/list rather than hardcoding a name.

const fail = (msg) => {
  console.error(`send_reply: ${msg}`);
  console.error('send_reply: reply NOT sent.');
  process.exit(1);
};

if (process.argv.length !== 4) {
  fail('usage: node send_reply.js <messageId> "<text>"');
}
const [messageId, text] = process.argv.slice(2);
if (!messageId.trim()) fail('messageId is empty');
if (!text.trim()) fail('text is empty');

const url = process.env.GMAIL_MCP_URL;
const token = process.env.GMAIL_MCP_TOKEN;
if (!url || !token) fail('GMAIL_MCP_URL and GMAIL_MCP_TOKEN must both be set');

let nextId = 1;
let sessionId = null;

async function rpc(method, params, { notify = false } = {}) {
  const body = { jsonrpc: '2.0', method };
  if (params !== undefined) body.params = params;
  if (!notify) body.id = nextId++;

  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;

  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${method}: ${raw.slice(0, 300)}`);
  if (notify) return null;

  let msg;
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const events = raw
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => JSON.parse(l.slice(5).trim()));
    msg = events.find((m) => m.id === body.id);
  } else {
    msg = JSON.parse(raw);
  }
  if (!msg) throw new Error(`no response for ${method}`);
  if (msg.error) throw new Error(`${method} error ${msg.error.code}: ${msg.error.message}`);
  return msg.result;
}

async function main() {
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'send_reply', version: '1.0.0' },
  });
  await rpc('notifications/initialized', undefined, { notify: true });

  const { tools = [] } = (await rpc('tools/list', {})) ?? {};
  const sendTool = tools.find((t) => /send/i.test(t.name) && t.inputSchema?.properties?.replyToMessageId);
  if (!sendTool) {
    const names = tools.map((t) => t.name).join(', ') || '(none)';
    fail(`server has no send tool that accepts replyToMessageId. Tools available: ${names}`);
  }
  const required = sendTool.inputSchema.required ?? [];
  if (required.some((k) => k !== 'replyToMessageId' && k !== 'body')) {
    fail(`send tool "${sendTool.name}" requires fields this script does not supply: ${required.join(', ')}`);
  }

  const result = await rpc('tools/call', {
    name: sendTool.name,
    arguments: { replyToMessageId: messageId, body: text },
  });
  const contentText = result?.content?.[0]?.text;
  if (result?.isError) fail(`tool "${sendTool.name}" returned an error: ${contentText ?? '(no detail)'}`);

  let payload = result?.structuredContent ?? null;
  if (!payload && contentText) {
    try {
      payload = JSON.parse(contentText);
    } catch {
      payload = null;
    }
  }
  if (!payload?.id) fail(`tool "${sendTool.name}" did not confirm a sent message`);

  console.log(`send_reply: reply sent. id=${payload.id}${payload.threadId ? ` threadId=${payload.threadId}` : ''}`);
  process.exit(0);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
