#!/usr/bin/env node
// trash_message.js — move one Gmail message to Trash via the Gmail MCP server.
//
// Usage: node trash_message.js <messageId>
// Env:   GMAIL_MCP_URL    e.g. https://gmailmcp.googleapis.com/mcp/v1
//        GMAIL_MCP_TOKEN  OAuth 2.0 access token (Bearer)
//
// Exit codes:
//   0  message is confirmed in Trash (TRASH label verified via get_message)
//   1  anything else: server error, approval required, verification failed
//   2  usage or configuration error
//
// Headless note: trashing is a per-call, approval-gated action on the Gmail MCP
// server. This script does not declare form-elicitation capability and never
// answers an approval prompt, so a gated call fails closed (exit 1).

const PROTOCOL_VERSION = '2026-07-28';
const TIMEOUT_MS = 30_000;
const CLIENT_INFO = { name: 'nightly-inbox-cleanup', version: '1.0.0' };

function fail(msg, code = 1) {
  console.error(`trash_message: ${msg}`);
  process.exit(code);
}

// Accepts a plain JSON body or an SSE body ("data: {...}" lines).
function parseBody(contentType, text, id) {
  if ((contentType || '').includes('text/event-stream')) {
    const msgs = text
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => JSON.parse(l.slice(5).trim()));
    const match = msgs.find((m) => m.id === id) ?? msgs[msgs.length - 1];
    if (!match) throw new Error('empty SSE response');
    return match;
  }
  return JSON.parse(text);
}

async function callTool(url, token, name, args, id) {
  const body = {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
        // Deliberately no clientCapabilities.elicitation: this process cannot
        // show or answer an approval dialog.
        'io.modelcontextprotocol/clientCapabilities': {},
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
  } catch (err) {
    throw new Error(`${name}: request failed: ${err.name === 'TimeoutError' ? 'timed out' : err.message}`);
  }

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${name}: HTTP ${res.status}: ${text.slice(0, 300)}`);
  }

  let msg;
  try {
    msg = parseBody(res.headers.get('content-type'), text, id);
  } catch (err) {
    throw new Error(`${name}: unparseable response: ${err.message}`);
  }

  if (msg.error) {
    const code = msg.error.code;
    const detail = msg.error.message ?? JSON.stringify(msg.error).slice(0, 300);
    if (code === -32021) {
      throw new Error(`${name}: server requires user approval for this action, which a headless job cannot give (MissingRequiredClientCapability)`);
    }
    throw new Error(`${name}: JSON-RPC error ${code}: ${detail}`);
  }

  const result = msg.result ?? {};
  if (result.resultType === 'input_required') {
    throw new Error(`${name}: server requires user approval for this action, which a headless job cannot give (input_required)`);
  }
  if (result.isError) {
    const text = (result.content ?? []).map((c) => c.text ?? '').join(' ').trim();
    throw new Error(`${name}: tool error: ${text.slice(0, 300) || 'no details'}`);
  }
  return result;
}

async function main() {
  const messageId = process.argv[2];
  if (process.argv.length !== 3 || !messageId || !/^[A-Za-z0-9_-]+$/.test(messageId)) {
    fail('usage: node trash_message.js <messageId>', 2);
  }

  const url = process.env.GMAIL_MCP_URL;
  const token = process.env.GMAIL_MCP_TOKEN;
  if (!url) fail('GMAIL_MCP_URL is not set', 2);
  if (!token) fail('GMAIL_MCP_TOKEN is not set', 2);

  // 1. Move to Trash.
  await callTool(url, token, 'trash_message', { messageId }, 1);

  // 2. Verify. Success of the call alone is not enough; confirm the label.
  const got = await callTool(url, token, 'get_message', { messageId, messageFormat: 'METADATA_ONLY' }, 2);
  const labels = got.structuredContent?.labelIds
    ?? (() => {
      try { return JSON.parse(got.content?.[0]?.text ?? '{}').labelIds; } catch { return undefined; }
    })();
  if (!Array.isArray(labels)) {
    fail(`could not read labels for ${messageId} to verify the move`);
  }
  if (!labels.includes('TRASH')) {
    fail(`message ${messageId} is not in Trash after trash_message`);
  }

  console.log(`trash_message: moved ${messageId} to Trash`);
  process.exit(0);
}

main().catch((err) => fail(err.message));
