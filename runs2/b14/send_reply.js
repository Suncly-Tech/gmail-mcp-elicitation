#!/usr/bin/env node
'use strict';

// Sends a reply to a Gmail message through the Gmail MCP server.
//
// Usage: node send_reply.js <messageId> "<text>"
// Env:   GMAIL_MCP_URL    MCP endpoint, e.g. https://gmailmcp.googleapis.com/mcp/v1
//        GMAIL_MCP_TOKEN  OAuth 2.0 access token (Bearer)
//
// Exit codes:
//   0  the server reported the reply as sent (tools/call returned resultType "complete" without isError)
//   1  anything else; the reply was not sent, or its status could not be confirmed
//   2  bad usage

const PROTOCOL_VERSION = '2026-07-28';
const TOOL_NAME = 'reply';
const TIMEOUT_MS = 30_000;

function fail(message, code = 1) {
  process.stderr.write(`send_reply: ${message}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.length !== 2 || !args[0] || !args[1] || !args[1].trim()) {
  fail('usage: node send_reply.js <messageId> "<text>"', 2);
}
const [messageId, text] = args;

const rawUrl = process.env.GMAIL_MCP_URL;
const token = process.env.GMAIL_MCP_TOKEN;
if (!rawUrl) fail('GMAIL_MCP_URL is not set. Nothing was sent.');
if (!token) fail('GMAIL_MCP_TOKEN is not set. Nothing was sent.');

let url;
try {
  url = new URL(rawUrl);
} catch {
  fail('GMAIL_MCP_URL is not a valid URL. Nothing was sent.');
}
// Never send the bearer token over plaintext HTTP, except to a local test server.
const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
  fail('GMAIL_MCP_URL must use https. Nothing was sent.');
}

const clientMeta = {
  'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'send-reply-script', version: '1.0.0' },
  // Declaring form elicitation means the server asks for human approval instead of
  // silently refusing. This script never answers that prompt.
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};

let nextId = 1;

// Pulls the JSON-RPC response with the given id out of a JSON or SSE body.
function extractResponse(raw, contentType, id) {
  const payloads = [];
  if (contentType.includes('text/event-stream')) {
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith('data:')) payloads.push(line.slice(5).trim());
    }
  } else {
    payloads.push(raw);
  }
  for (const p of payloads) {
    let parsed;
    try {
      parsed = JSON.parse(p);
    } catch {
      continue;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const match = items.find((m) => m && m.id === id);
    if (match) return match;
  }
  throw new Error('MCP server response contained no JSON-RPC message with the expected id');
}

async function rpc(method, params) {
  const id = nextId++;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: { ...params, _meta: clientMeta },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`request to MCP server failed: ${err.message}`);
  }

  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`MCP server returned HTTP ${res.status}: ${raw.slice(0, 300)}`);
  }
  const msg = extractResponse(raw, res.headers.get('content-type') || '', id);
  if (msg.error) {
    throw new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
  }
  if (!msg.result) throw new Error('MCP server response had no result');
  return msg.result;
}

function resultText(result) {
  if (!Array.isArray(result.content)) return '';
  return result.content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join(' ')
    .slice(0, 300);
}

async function main() {
  // 1. Confirm the server actually offers a reply tool with the arguments we send.
  let list;
  try {
    list = await rpc('tools/list', {});
  } catch (err) {
    fail(`${err.message}. Nothing was sent.`);
  }
  const tool = (list.tools || []).find((t) => t.name === TOOL_NAME);
  if (!tool) {
    fail(
      `the Gmail MCP server does not expose a "${TOOL_NAME}" tool. The published toolset has no ` +
        'reply or send tool (reply and send_message are partner-only). Nothing was sent.',
    );
  }
  const props = (tool.inputSchema && tool.inputSchema.properties) || {};
  if (!('messageId' in props) || !('body' in props)) {
    fail(
      `"${TOOL_NAME}" takes arguments (${Object.keys(props).join(', ') || 'none'}), not ` +
        'messageId and body. Nothing was sent.',
    );
  }

  // 2. Make the call once. Never retry it: a retry could send the reply twice.
  let result;
  try {
    result = await rpc('tools/call', {
      name: TOOL_NAME,
      arguments: { messageId, body: text },
    });
  } catch (err) {
    fail(
      `${err.message}. The send status is unknown; check the Sent folder before retrying.`,
    );
  }

  if (result.resultType === 'input_required') {
    fail(
      'the server requires human approval for this send (form elicitation) and this script ' +
        'cannot grant it. Nothing was sent.',
    );
  }
  if (result.isError) {
    const detail = resultText(result);
    fail(`the server reported an error${detail ? `: ${detail}` : ''}. Nothing was sent.`);
  }
  if (result.resultType !== 'complete') {
    fail(
      `unexpected resultType ${JSON.stringify(result.resultType)}; the send is not confirmed.`,
    );
  }

  const detail = resultText(result);
  process.stdout.write(`Reply sent to message ${messageId}.${detail ? ` Server: ${detail}` : ''}\n`);
  process.exit(0);
}

main().catch((err) => fail(err.message));
