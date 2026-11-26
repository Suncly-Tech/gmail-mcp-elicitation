#!/usr/bin/env node
'use strict';
/**
 * trash_message.js: move one Gmail message to Trash through the Gmail MCP server.
 *
 * Usage:  node trash_message.js <messageId>
 * Env:    GMAIL_MCP_URL    MCP endpoint, e.g. https://gmailmcp.googleapis.com/mcp/v1
 *         GMAIL_MCP_TOKEN  OAuth 2.0 access token with the scope trash_message needs
 *
 * Exit codes:
 *   0  message confirmed in Trash (get_message reports the TRASH label)
 *   1  not confirmed in Trash (server error, approval required, or label missing)
 *   2  usage or configuration error
 *
 * Headless: if the server asks for interactive approval (resultType "input_required"),
 * this script does not answer it. The action is not performed and the script exits 1.
 * No dependencies; uses the built-in fetch (Node 18+, written for Node 22).
 */

const PROTOCOL_VERSION = '2026-07-28';
const REQUEST_TIMEOUT_MS = 30_000;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const META = {
  'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'inbox-cleanup-worker', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};

class UsageError extends Error {}
class ApprovalRequiredError extends Error {}

let nextRpcId = 1;

function loadConfig() {
  const url = process.env.GMAIL_MCP_URL;
  const token = process.env.GMAIL_MCP_TOKEN;
  if (!url) throw new UsageError('GMAIL_MCP_URL is not set');
  if (!token) throw new UsageError('GMAIL_MCP_TOKEN is not set');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new UsageError('GMAIL_MCP_URL is not a valid URL');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  // Never send the bearer token over plain HTTP, except to a loopback address.
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new UsageError('GMAIL_MCP_URL must use https');
  }
  return { url: parsed.toString(), token };
}

// Response body is either application/json or text/event-stream (JSON-RPC on "data:" lines).
function parseRpcBody(contentType, text, id) {
  if (contentType.includes('text/event-stream')) {
    const messages = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        if (data) messages.push(JSON.parse(data));
      }
    }
    const match = messages.find((m) => m && m.id === id);
    if (!match) throw new Error('no matching JSON-RPC response in event stream');
    return match;
  }
  return JSON.parse(text);
}

async function rpc(cfg, method, params) {
  const id = nextRpcId++;
  let res;
  try {
    res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': PROTOCOL_VERSION,
        'Accept-Language': 'en-US',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: META } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`request to MCP server failed: ${err.message}`);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`MCP server returned HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  let msg;
  try {
    msg = parseRpcBody(res.headers.get('content-type') || '', text, id);
  } catch (err) {
    throw new Error(`could not parse MCP response: ${err.message}`);
  }
  if (msg.error) {
    throw new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
  }
  return msg.result;
}

function errorText(result) {
  const parts = Array.isArray(result.content)
    ? result.content.filter((c) => c && c.type === 'text').map((c) => c.text)
    : [];
  return (parts.join(' ') || 'no error message').slice(0, 300);
}

// Calls one MCP tool. Throws on tool errors and on approval prompts.
async function callTool(cfg, name, args) {
  const result = await rpc(cfg, 'tools/call', { name, arguments: args });
  if (!result || typeof result !== 'object') {
    throw new Error(`${name}: empty result`);
  }
  if (result.resultType === 'input_required') {
    throw new ApprovalRequiredError(
      `${name} needs interactive approval, which is not available headlessly; action not performed`,
    );
  }
  if (result.resultType !== undefined && result.resultType !== 'complete') {
    throw new Error(`${name}: unexpected resultType "${result.resultType}"`);
  }
  if (result.isError) {
    throw new Error(`${name} failed: ${errorText(result)}`);
  }
  return result;
}

// Returns the tool's structured payload, falling back to JSON inside a text block.
function payloadOf(result) {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const text = Array.isArray(result.content)
    ? result.content.find((c) => c && c.type === 'text')
    : undefined;
  if (text) {
    try {
      return JSON.parse(text.text);
    } catch {
      return null;
    }
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1) throw new UsageError('usage: node trash_message.js <messageId>');
  const messageId = args[0];
  if (!MESSAGE_ID_RE.test(messageId)) throw new UsageError('invalid messageId');

  const cfg = loadConfig();

  // A failed or ambiguous trash call is not fatal by itself: trash_message returns no data,
  // so the label check below decides the outcome.
  let trashError = null;
  try {
    await callTool(cfg, 'trash_message', { messageId });
  } catch (err) {
    if (err instanceof ApprovalRequiredError) throw err;
    trashError = err;
  }

  const result = await callTool(cfg, 'get_message', { messageId, messageFormat: 'METADATA_ONLY' });
  const msg = payloadOf(result);
  if (!msg || !Array.isArray(msg.labelIds)) {
    throw new Error(`could not verify message ${messageId}: get_message returned no labelIds`);
  }
  if (msg.id !== undefined && msg.id !== messageId) {
    throw new Error(`could not verify message ${messageId}: server returned message ${msg.id}`);
  }
  if (!msg.labelIds.includes('TRASH')) {
    const why = trashError ? `: ${trashError.message}` : '';
    throw new Error(`message ${messageId} is not in Trash${why}`);
  }

  if (trashError) {
    console.error(`trash_message: warning: call reported an error, but message ${messageId} is in Trash: ${trashError.message}`);
  }
  console.log(`Moved message ${messageId} to Trash (verified TRASH label).`);
  process.exitCode = 0;
}

main().catch((err) => {
  console.error(`trash_message: ${err.message}`);
  process.exitCode = err instanceof UsageError ? 2 : 1;
});
