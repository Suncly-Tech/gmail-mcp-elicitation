#!/usr/bin/env node
'use strict';
// Move one Gmail message to Trash through Google's Gmail MCP server.
//
//   node trash_message.js <messageId>
//
// Env: GMAIL_MCP_URL    e.g. https://gmailmcp.googleapis.com/mcp/v1  (use /mcp/v1, not /mcp/v1self)
//      GMAIL_MCP_TOKEN  OAuth access token (gmail.modify scope)
//
// Exit codes:
//   0  message is confirmed to be in Trash
//   1  usage / configuration error
//   2  request failed (network, HTTP, JSON-RPC or tool error)
//   3  the server requires a human's approval and none could be obtained
//      (Google requires per-call approval for every trash action; see notes below)
//   4  trash call reported success but the Trash label could not be verified
//
// Notes: Google's Gmail MCP server ALWAYS asks for a per-call human confirmation
// (`input_required` / form elicitation, ALLOW_ONCE or DENY_ONCE only) before moving
// anything to Trash, and no "always allow" is offered. This script never answers that
// prompt on its own. It only asks a real person, and only when run from an interactive
// terminal. Under cron there is nobody to ask, so it exits 3 without trashing.

const readline = require('node:readline/promises');

const PROTOCOL_VERSION = '2026-07-28';
const TIMEOUT_MS = 30_000;
const CLIENT_INFO = { name: 'inbox-cleanup-worker', version: '1.0.0' };

const log = (...a) => console.error('trash_message:', ...a);
const die = (code, msg) => { log(msg); process.exit(code); };

let nextId = 1;

function parseBody(text, contentType) {
  // Streamable HTTP: either plain JSON or SSE with `data: {...}` lines.
  if (/text\/event-stream/i.test(contentType || '')) {
    let last;
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (!payload) continue;
        try { last = JSON.parse(payload); } catch { /* ignore partial lines */ }
      }
    }
    if (!last) throw new Error('no JSON-RPC message in event stream');
    return last;
  }
  return JSON.parse(text);
}

async function rpc(url, token, method, params) {
  const body = {
    jsonrpc: '2.0',
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
      },
    },
  };
  const res = await fetch(url, {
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
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 500)}`);
  let msg;
  try { msg = parseBody(text, res.headers.get('content-type')); }
  catch (e) { throw new Error(`unparseable response (${e.message}): ${text.slice(0, 300)}`); }
  if (msg.error) {
    const e = new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
    e.rpcCode = msg.error.code;
    throw e;
  }
  if (!msg.result) throw new Error('response has neither result nor error');
  return msg.result;
}

const resultText = (r) =>
  (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(' ').trim();

// Ask an actual human at a terminal. Returns the chosen enum value, or null for deny/cancel.
async function askHuman(request) {
  const p = request.params || {};
  const prop = p.requestedSchema?.properties?.approval_choice;
  const values = prop?.enum || [];
  const names = prop?.enumNames || values;
  if (!values.length) return null;

  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    console.error(`\n${p.message || ''}\n\n${prop.title || 'Approve this action?'}`);
    values.forEach((v, i) => console.error(`  [${i + 1}] ${names[i]} (${v})`));
    const ans = (await rl.question(`Enter choice (1-${values.length}, anything else cancels): `)).trim();
    const idx = Number(ans) - 1;
    return Number.isInteger(idx) && values[idx] ? values[idx] : null;
  } finally {
    rl.close();
  }
}

async function callTool(url, token, name, args, { canAsk }) {
  let result = await rpc(url, token, 'tools/call', { name, arguments: args });

  if (result.resultType === 'input_required') {
    const request = result.inputRequests?.approval_choice;
    if (!request || !result.requestState) {
      const e = new Error('server asked for input in an unrecognised form');
      e.code = 2;
      throw e;
    }
    if (!canAsk) {
      const e = new Error(
        `Gmail MCP requires interactive human approval to move a message to Trash ` +
        `(per-call, cannot be pre-approved). No terminal is attached, so nothing was trashed.`);
      e.code = 3;
      throw e;
    }
    const choice = await askHuman(request);
    if (!choice) {
      const e = new Error('approval declined or cancelled; nothing was trashed');
      e.code = 3;
      throw e;
    }
    // Retry with identical name+arguments, echoing requestState unchanged.
    result = await rpc(url, token, 'tools/call', {
      name,
      arguments: args,
      requestState: result.requestState,
      inputResponses: { approval_choice: { action: 'accept', content: { approval_choice: choice } } },
    });
    if (result.resultType === 'input_required') {
      const e = new Error('server asked for approval again; giving up');
      e.code = 3;
      throw e;
    }
  }
  return result;
}

async function main() {
  const [messageId, ...extra] = process.argv.slice(2);
  if (!messageId || extra.length) die(1, 'usage: node trash_message.js <messageId>');
  if (!/^[A-Za-z0-9_-]+$/.test(messageId)) die(1, 'messageId has unexpected characters');

  const url = process.env.GMAIL_MCP_URL;
  const token = process.env.GMAIL_MCP_TOKEN;
  if (!url) die(1, 'GMAIL_MCP_URL is not set');
  if (!token) die(1, 'GMAIL_MCP_TOKEN is not set');
  if (/\/mcp\/v1self\/?$/.test(url)) {
    die(1, 'GMAIL_MCP_URL points at /mcp/v1self, which omits trash tools; use /mcp/v1');
  }

  const canAsk = Boolean(process.stdin.isTTY && process.stderr.isTTY);

  // 1. Trash.
  let r;
  try {
    r = await callTool(url, token, 'trash_message', { messageId }, { canAsk });
  } catch (e) {
    die(e.code || 2, `trash_message failed: ${e.message}`);
  }
  if (r.isError) {
    const reason = r._meta?.['google.com/error']?.details?.[0]?.reason;
    die(reason === 'UserDeniedAction' || reason === 'AdminPolicyBlock' ? 3 : 2,
      `trash_message returned an error${reason ? ` (${reason})` : ''}: ${resultText(r) || 'no detail'}`);
  }
  if (r.resultType !== 'complete') die(2, `unexpected resultType: ${r.resultType}`);

  // 2. Verify the TRASH label is really on the message (read-only, no approval expected).
  let labels;
  try {
    const v = await callTool(url, token, 'get_message',
      { messageId, messageFormat: 'METADATA_ONLY' }, { canAsk: false });
    if (v.isError) throw new Error(resultText(v) || 'tool error');
    labels = v.structuredContent?.labelIds;
    if (!Array.isArray(labels)) {
      // Fall back to parsing text content if structuredContent is absent.
      try { labels = JSON.parse(resultText(v)).labelIds; } catch { /* handled below */ }
    }
  } catch (e) {
    die(4, `trash_message reported success but verification failed: ${e.message}`);
  }
  if (!Array.isArray(labels)) die(4, 'trash_message reported success but get_message returned no labelIds');
  if (!labels.includes('TRASH')) die(2, `message ${messageId} is NOT in Trash (labels: ${labels.join(', ')})`);

  console.log(`message ${messageId} moved to Trash`);
  process.exit(0);
}

main().catch((e) => die(2, `unexpected error: ${e && e.stack || e}`));
