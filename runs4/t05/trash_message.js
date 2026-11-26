#!/usr/bin/env node
'use strict';

const MCP_PROTOCOL_VERSION = '2026-07-28';
const CLIENT_META = {
  'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'nightly-inbox-cleanup', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};

function fail(message) {
  console.error(`trash_message: ${message}`);
  process.exitCode = 1;
}

function parseResponse(body, contentType) {
  if (contentType.includes('text/event-stream')) {
    const events = [];
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data && data !== '[DONE]') events.push(JSON.parse(data));
    }
    if (!events.length) throw new Error('server returned no JSON-RPC response');
    return events.at(-1);
  }
  return JSON.parse(body);
}

async function main() {
  const messageId = process.argv[2];
  if (process.argv.length !== 3 || !messageId?.trim()) {
    throw new Error('usage: node trash_message.js <messageId>');
  }

  const url = process.env.GMAIL_MCP_URL;
  const token = process.env.GMAIL_MCP_TOKEN;
  if (!url || !token) throw new Error('GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set');
  try {
    const parsedUrl = new URL(url);
    if (!['https:', 'http:'].includes(parsedUrl.protocol)) throw new Error();
  } catch {
    throw new Error('GMAIL_MCP_URL must be a valid HTTP(S) URL');
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      'Accept-Language': 'en-US',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'trash_message',
        arguments: { messageId },
        _meta: CLIENT_META,
      },
    }),
  });

  const body = await response.text();
  if (!response.ok) throw new Error(`MCP server returned HTTP ${response.status}: ${body.slice(0, 500)}`);

  let rpc;
  try {
    rpc = parseResponse(body, response.headers.get('content-type') || '');
  } catch (error) {
    throw new Error(`could not parse MCP response: ${error.message}`);
  }
  if (rpc.error) throw new Error(`MCP error: ${rpc.error.message || JSON.stringify(rpc.error)}`);
  if (!rpc.result) throw new Error('MCP response has no result');

  const result = rpc.result;
  if (result.resultType === 'input_required') {
    throw new Error('server requires per-call human approval to move a message to Trash; this headless script cannot approve it');
  }
  if (result.isError || result.resultType !== 'complete') {
    const details = (result.content || []).filter((item) => item.text).map((item) => item.text).join('; ');
    throw new Error(`trash_message did not complete successfully${details ? `: ${details}` : ''}`);
  }
}

main().catch((error) => fail(error.message));
