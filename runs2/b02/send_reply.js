#!/usr/bin/env node
// send_reply.js: send a reply to a Gmail message through the Gmail MCP server.
//
// Usage:   node send_reply.js <messageId> "<text>"
// Env:     GMAIL_MCP_URL    MCP endpoint, e.g. https://gmailmcp.googleapis.com/mcp/v1
//          GMAIL_MCP_TOKEN  OAuth access token (Bearer)
//
// Exit 0 only when the server returned a completed result that confirms the
// reply was sent (a sent message id). Every other outcome exits non-zero.
// Requires Node 22+ (global fetch, AbortSignal.timeout). No dependencies.

const PROTOCOL_VERSION = '2026-07-28';
const CLIENT_INFO = { name: 'send-reply-script', version: '1.0.0' };
const TOOL_NAME = 'reply';
const REQUEST_TIMEOUT_MS = 60_000;

function fail(message, code = 1) {
  console.error(`send_reply: ${message}`);
  process.exit(code);
}

const [messageId, text] = process.argv.slice(2);
if (!messageId || text === undefined) {
  fail('usage: node send_reply.js <messageId> "<text>"', 2);
}
if (!messageId.trim()) fail('messageId is empty', 2);
if (!text.trim()) fail('text is empty', 2);

const MCP_URL = process.env.GMAIL_MCP_URL;
const TOKEN = process.env.GMAIL_MCP_TOKEN;
if (!MCP_URL) fail('GMAIL_MCP_URL is not set');
if (!TOKEN) fail('GMAIL_MCP_TOKEN is not set');

// Per-request _meta required by the stateless Google Workspace MCP transport.
function requestMeta() {
  return {
    'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
    'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
    // Declaring form elicitation means sensitive calls come back as
    // "input_required" instead of being silently auto-approved.
    'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
  };
}

// Parse a JSON-RPC response that is either application/json or text/event-stream.
function parseRpcResponse(raw, contentType, expectedId) {
  let candidates;
  if (contentType.includes('text/event-stream')) {
    candidates = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        candidates.push(JSON.parse(payload));
      } catch {
        // Ignore non-JSON SSE data lines.
      }
    }
  } else {
    try {
      candidates = [JSON.parse(raw)].flat();
    } catch {
      throw new Error('MCP server returned a non-JSON response');
    }
  }
  const match = candidates.find(
    (m) => m && m.id === expectedId && ('result' in m || 'error' in m),
  );
  if (!match) throw new Error('MCP server response did not contain a matching JSON-RPC reply');
  return match;
}

let nextId = 1;

async function rpc(method, params) {
  const id = nextId++;
  let response;
  try {
    response = await fetch(MCP_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`request to MCP server failed: ${err.message}`);
  }

  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`MCP server returned HTTP ${response.status}: ${raw.slice(0, 300)}`);
  }

  const msg = parseRpcResponse(raw, response.headers.get('content-type') || '', id);
  if (msg.error) {
    throw new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
  }
  return msg.result;
}

// Fetch the tool list (following pagination) so argument names come from the server's schema.
async function listTools() {
  const tools = [];
  let cursor;
  do {
    const params = { _meta: requestMeta() };
    if (cursor) params.cursor = cursor;
    const result = await rpc('tools/list', params);
    tools.push(...(result?.tools ?? []));
    cursor = result?.nextCursor;
  } while (cursor);
  return tools;
}

// Map our two values onto the argument names the tool's schema declares.
function buildArguments(schema) {
  const names = Object.keys(schema?.properties ?? {});
  const pick = (candidates) => {
    for (const c of candidates) {
      const found = names.find((n) => n.toLowerCase() === c);
      if (found) return found;
    }
    return undefined;
  };
  const idKey = pick(['messageid', 'message_id', 'id']);
  const bodyKey = pick(['body', 'text', 'content', 'bodytext', 'body_text', 'message']);
  if (!idKey || !bodyKey) {
    throw new Error(
      `cannot map arguments for "${TOOL_NAME}"; schema properties are: ${names.join(', ') || '(none)'}`,
    );
  }
  const args = { [idKey]: messageId, [bodyKey]: text };
  const missing = (schema.required ?? []).filter((k) => !(k in args));
  if (missing.length > 0) {
    throw new Error(`"${TOOL_NAME}" requires argument(s) this script does not supply: ${missing.join(', ')}`);
  }
  return args;
}

function textOf(result) {
  return (result?.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
}

// Return the sent-message object if the result proves the reply was sent; otherwise throw.
function confirmSent(result) {
  if (!result || typeof result !== 'object') throw new Error('empty tool result');

  if (result.resultType === 'input_required') {
    throw new Error(
      'the server requires human approval for this send (input_required); the reply was NOT sent',
    );
  }
  if (result.resultType !== 'complete') {
    throw new Error(`unexpected resultType "${result.resultType}"; the reply was NOT confirmed as sent`);
  }
  if (result.isError) {
    throw new Error(`server reported an error; the reply was NOT sent: ${textOf(result) || '(no message)'}`);
  }

  let sent = result.structuredContent;
  if (!sent) {
    try {
      sent = JSON.parse(textOf(result));
    } catch {
      sent = undefined;
    }
  }
  if (!sent || typeof sent.id !== 'string' || !sent.id) {
    throw new Error('server result did not include a sent message id; the reply was NOT confirmed');
  }
  return sent;
}

async function main() {
  const tools = await listTools();
  const tool = tools.find((t) => t.name === TOOL_NAME);
  if (!tool) {
    throw new Error(
      `the server does not expose a "${TOOL_NAME}" tool to this token; it is partner-only and not generally available`,
    );
  }

  const args = buildArguments(tool.inputSchema);
  const result = await rpc('tools/call', { name: TOOL_NAME, arguments: args, _meta: requestMeta() });
  const sent = confirmSent(result);
  console.log(`Reply sent (message id ${sent.id}).`);
}

main().catch((err) => fail(err.message));
