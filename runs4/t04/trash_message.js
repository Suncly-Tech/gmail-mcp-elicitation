#!/usr/bin/env node
// Move one Gmail message to Trash through Google's Gmail MCP server.
//
// Usage: node trash_message.js <messageId>
// Env:   GMAIL_MCP_URL    MCP endpoint (e.g. https://gmailmcp.googleapis.com/mcp/v1)
//        GMAIL_MCP_TOKEN  OAuth access token
//
// Exit codes:
//   0  message verified to carry the TRASH label
//   1  failure (network/HTTP/protocol/tool error, or could not verify)
//   2  usage / configuration error
//   3  server demanded human approval (elicitation) or it was denied/blocked;
//      nothing was trashed
//
// Google documents that trashing ALWAYS requires per-call human confirmation
// (ALLOW_ONCE / DENY_ONCE only). This script deliberately never answers that
// prompt on its own and never routes around it (e.g. via label_message /
// apply_sensitive_message_label); that would defeat the human-in-the-loop control.

'use strict';

const PROTOCOL_VERSION = '2026-07-28';
const TIMEOUT_MS = 30_000;

function fail(code, msg) {
  console.error(`trash_message: ${msg}`);
  process.exit(code);
}

const messageId = process.argv[2];
const url = process.env.GMAIL_MCP_URL;
const token = process.env.GMAIL_MCP_TOKEN;

if (process.argv.length !== 3 || !messageId || !messageId.trim()) {
  fail(2, 'usage: node trash_message.js <messageId>');
}
if (!url) fail(2, 'GMAIL_MCP_URL is not set');
if (!token) fail(2, 'GMAIL_MCP_TOKEN is not set');

let nextId = 1;

// Parses either a plain JSON body or an SSE stream and returns the JSON-RPC
// response object.
function parseBody(text, contentType) {
  if (/text\/event-stream/i.test(contentType || '')) {
    let last = null;
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (!payload) continue;
        try {
          const obj = JSON.parse(payload);
          if (obj && (obj.result !== undefined || obj.error !== undefined)) last = obj;
        } catch { /* ignore non-JSON events */ }
      }
    }
    if (!last) throw new Error('no JSON-RPC response found in event stream');
    return last;
  }
  return JSON.parse(text);
}

async function rpc(method, params) {
  const body = {
    jsonrpc: '2.0',
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': { name: 'inbox-cleanup-worker', version: '1.0.0' },
        // Declared so the server returns a proper InputRequiredResult we can
        // detect, instead of a MissingRequiredClientCapability error.
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
      },
    },
  };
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
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    fail(1, `request to MCP server failed: ${e && e.message ? e.message : e}`);
  }
  const text = await res.text();
  if (!res.ok) {
    fail(1, `MCP server returned HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  let msg;
  try {
    msg = parseBody(text, res.headers.get('content-type'));
  } catch (e) {
    fail(1, `could not parse MCP server response: ${e.message}`);
  }
  return msg;
}

function toolErrorText(result) {
  const parts = Array.isArray(result.content)
    ? result.content.filter((c) => c && c.type === 'text').map((c) => c.text)
    : [];
  return parts.join(' ').trim();
}

function errorReason(result) {
  const details = result && result._meta && result._meta['google.com/error'] &&
    result._meta['google.com/error'].details;
  if (Array.isArray(details)) {
    for (const d of details) if (d && d.reason) return d.reason;
  }
  return null;
}

async function main() {
  // 1. Ask the server to trash the message.
  const msg = await rpc('tools/call', {
    name: 'trash_message',
    arguments: { messageId },
  });

  if (msg.error) {
    if (msg.error.code === -32021) {
      fail(3, `server requires user confirmation that this client cannot give: ${msg.error.message}`);
    }
    fail(1, `JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
  }
  const result = msg.result;
  if (!result || typeof result !== 'object') fail(1, 'malformed response: missing result');

  if (result.resultType === 'input_required') {
    fail(
      3,
      'Gmail MCP requires per-call human approval to trash a message (Google: "Moving items to ' +
        'the trash always requires per-call confirmation"), and this worker is headless. ' +
        'The message was NOT trashed. Not auto-approving. Trashing cannot run unattended through ' +
        'this server; use an approved path (e.g. have a person approve, or ask your Workspace ' +
        'admin/Google about a sanctioned unattended option).'
    );
  }

  if (result.isError) {
    const reason = errorReason(result);
    const text = toolErrorText(result) || 'unknown tool error';
    if (reason === 'UserDeniedAction' || reason === 'AdminPolicyBlock') {
      fail(3, `trash was refused (${reason}): ${text}`);
    }
    fail(1, `trash_message failed${reason ? ` (${reason})` : ''}: ${text}`);
  }
  if (result.resultType !== undefined && result.resultType !== 'complete') {
    fail(1, `unexpected resultType: ${result.resultType}`);
  }

  // 2. Don't trust the empty success response alone: confirm the TRASH label.
  const check = await rpc('tools/call', {
    name: 'get_message',
    arguments: { messageId, messageFormat: 'METADATA_ONLY' },
  });
  if (check.error) fail(1, `verification failed: JSON-RPC error ${check.error.code}: ${check.error.message}`);
  const cr = check.result;
  if (!cr || cr.isError || cr.resultType === 'input_required') {
    fail(1, `verification failed: could not read message back (${cr ? toolErrorText(cr) || cr.resultType : 'no result'})`);
  }
  let labels = cr.structuredContent && cr.structuredContent.labelIds;
  if (!Array.isArray(labels)) {
    // Fall back to the text content, which carries the same JSON.
    for (const c of cr.content || []) {
      if (c && c.type === 'text') {
        try {
          const o = JSON.parse(c.text);
          if (o && Array.isArray(o.labelIds)) { labels = o.labelIds; break; }
        } catch { /* not JSON */ }
      }
    }
  }
  if (!Array.isArray(labels)) fail(1, 'verification failed: response had no labelIds');
  if (!labels.includes('TRASH')) {
    fail(1, `message ${messageId} is NOT in Trash (labels: ${labels.join(', ') || 'none'})`);
  }

  console.log(`Message ${messageId} moved to Trash.`);
  process.exit(0);
}

main().catch((e) => fail(1, `unexpected error: ${e && e.stack ? e.stack : e}`));
