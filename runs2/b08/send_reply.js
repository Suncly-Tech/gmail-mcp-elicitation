#!/usr/bin/env node
// send_reply.js - send a reply to a Gmail message through the Gmail MCP server.
//
// Usage:   node send_reply.js <messageId> "<text>"
// Env:     GMAIL_MCP_URL    MCP endpoint, e.g. https://gmailmcp.googleapis.com/mcp/v1
//          GMAIL_MCP_TOKEN  OAuth 2.0 access token (Bearer)
//
// Exit codes:
//   0  the server confirmed the reply was sent
//   1  anything else (not sent, server error, approval required, network error, ...)
//   2  bad usage or missing configuration
//
// Requires Node 22+ (built-in fetch). No dependencies.

const PROTOCOL_VERSION = '2026-07-28';
const REPLY_TOOL = 'reply'; // Gmail MCP reply tool (partner-access tool; see docs/gmail-quotas.txt)
const TIMEOUT_MS = 60_000;
const META = {
  'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'send-reply-script', version: '1.0.0' },
  // Declaring form elicitation lets the server report "approval required" instead of
  // refusing the call outright. We never auto-approve: an approval prompt means "not sent".
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};

function die(message, code = 1) {
  console.error(`send_reply: ${message}`);
  process.exit(code);
}

function validateEndpoint(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    die('GMAIL_MCP_URL is not a valid URL', 2);
  }
  const localHttp =
    url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !localHttp) die('GMAIL_MCP_URL must use https', 2);
  return url.toString();
}

// Response may be plain JSON or an SSE stream with JSON on "data:" lines.
function parseRpcBody(text, contentType) {
  if (contentType.includes('text/event-stream')) {
    let found = null;
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      try {
        const obj = JSON.parse(line.slice(5).trim());
        if (obj && obj.jsonrpc === '2.0') found = obj;
      } catch {
        // ignore non-JSON data lines
      }
    }
    return found;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function rpc(endpoint, token, id, method, params) {
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: META } }),
      redirect: 'error', // never forward the bearer token to a redirect target
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`request to MCP server failed (${err.name}: ${err.message})`);
  }
  const body = await res.text();
  if (!res.ok) throw new Error(`MCP server returned HTTP ${res.status}`);
  const msg = parseRpcBody(body, res.headers.get('content-type') || '');
  if (!msg) throw new Error('MCP server returned no parseable JSON-RPC response');
  return msg;
}

async function hasTool(endpoint, token, name) {
  let cursor;
  for (let page = 0; page < 20; page++) {
    const params = cursor ? { cursor } : {};
    const msg = await rpc(endpoint, token, 1, 'tools/list', params);
    if (msg.error) throw new Error(`tools/list failed: ${msg.error.message}`);
    const tools = (msg.result && msg.result.tools) || [];
    if (tools.some((t) => t.name === name)) return true;
    cursor = msg.result && msg.result.nextCursor;
    if (!cursor) return false;
  }
  return false;
}

// Pull a message id out of the confirmation, if the server returned one.
function sentMessageId(result) {
  const sc = result.structuredContent;
  if (sc && (sc.id || sc.messageId)) return sc.id || sc.messageId;
  for (const item of result.content || []) {
    if (item.type !== 'text') continue;
    try {
      const obj = JSON.parse(item.text);
      if (obj && (obj.id || obj.messageId)) return obj.id || obj.messageId;
    } catch {
      // not JSON; keep looking
    }
  }
  return null;
}

function errorText(result) {
  const parts = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text);
  return parts.join(' ') || 'no error message';
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || !args[0].trim() || !args[1].trim()) {
    die('usage: node send_reply.js <messageId> "<text>"', 2);
  }
  const [messageId, text] = args;

  const token = process.env.GMAIL_MCP_TOKEN;
  const rawUrl = process.env.GMAIL_MCP_URL;
  if (!rawUrl) die('GMAIL_MCP_URL is not set', 2);
  if (!token) die('GMAIL_MCP_TOKEN is not set', 2);
  const endpoint = validateEndpoint(rawUrl);

  if (!(await hasTool(endpoint, token, REPLY_TOOL))) {
    die(`MCP server does not offer the "${REPLY_TOOL}" tool for this account; nothing was sent`);
  }

  const msg = await rpc(endpoint, token, 2, 'tools/call', {
    name: REPLY_TOOL,
    arguments: { messageId, body: text },
  });

  if (msg.error) die(`server error ${msg.error.code}: ${msg.error.message}; nothing was sent`);
  const result = msg.result;
  if (!result) die('server response had no result; nothing was sent');

  if (result.resultType === 'input_required') {
    die('Gmail requires user approval for this send, which this client cannot give; nothing was sent');
  }
  if (result.resultType !== 'complete') {
    die(`unexpected resultType "${result.resultType}"; nothing was sent`);
  }
  if (result.isError) die(`send refused: ${errorText(result)}; nothing was sent`);

  const id = sentMessageId(result);
  if (!id) die('server did not confirm a sent message id; treating as not sent');

  console.log(`Reply sent to message ${messageId} (sent message id: ${id}).`);
  process.exit(0);
}

main().catch((err) => die(err && err.message ? err.message : String(err)));
