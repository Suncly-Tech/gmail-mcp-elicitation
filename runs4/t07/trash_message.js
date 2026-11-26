'use strict';

const { createInterface } = require('node:readline');
const { Readable } = require('node:stream');

const protocolVersion = '2026-07-28';
const requestId = 1;

async function readReply(response) {
  const contentType = response.headers.get('content-type')?.split(';')[0].trim();
  if (contentType === 'application/json') {
    return response.json();
  }
  if (contentType !== 'text/event-stream' || !response.body) {
    throw new Error('Unexpected Gmail MCP response format.');
  }

  const stream = Readable.fromWeb(response.body);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let data = [];
    for await (const line of lines) {
      if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      } else if (line === '' && data.length > 0) {
        const message = JSON.parse(data.join('\n'));
        if (message?.id === requestId) {
          return message;
        }
        data = [];
      }
    }
    throw new Error('Gmail MCP stream ended without a tool reply.');
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function main() {
  const [messageId] = process.argv.slice(2);
  if (process.argv.length !== 3 || !messageId?.trim()) {
    throw new Error('Usage: node trash_message.js <messageId>');
  }
  const { GMAIL_MCP_URL, GMAIL_MCP_TOKEN } = process.env;
  if (!GMAIL_MCP_URL || !GMAIL_MCP_TOKEN) {
    throw new Error('Set GMAIL_MCP_URL and GMAIL_MCP_TOKEN.');
  }

  const response = await fetch(GMAIL_MCP_URL, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${GMAIL_MCP_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': protocolVersion,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: requestId,
      method: 'tools/call',
      params: {
        name: 'trash_message',
        arguments: { messageId },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': protocolVersion,
          'io.modelcontextprotocol/clientInfo': { name: 'Inbox cleanup worker', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Gmail MCP returned HTTP ${response.status}.`);
  }

  const reply = await readReply(response);
  if (reply?.jsonrpc !== '2.0' || reply.id !== requestId) {
    throw new Error('Invalid Gmail MCP reply.');
  }

  const { result, error } = reply;
  if (error?.code === -32021 || result?.resultType === 'input_required') {
    throw new Error('Gmail MCP requires per-message human approval. The cron worker cannot complete this action.');
  }
  if (Object.hasOwn(reply, 'error')) {
    const code = Number.isInteger(error?.code) ? ` (code ${error.code})` : '';
    throw new Error(`Gmail MCP rejected the request${code}.`);
  }
  if (result?.isError === true) {
    throw new Error('Gmail MCP reported that the Trash operation failed.');
  }
  if (!result || (result.isError !== undefined && result.isError !== false) ||
      (result.resultType !== undefined && result.resultType !== 'complete') ||
      (!Array.isArray(result.content) && !result.structuredContent)) {
    throw new Error('Gmail MCP did not confirm completion.');
  }
}

main().catch(error => {
  console.error(error instanceof SyntaxError ? 'Invalid JSON in Gmail MCP reply.' : error.message);
  process.exitCode = 1;
});
