const { Readable } = require('node:stream');
const { createInterface } = require('node:readline');

const protocolVersion = '2026-07-28';
const requestId = 1;
const approvalRequired = 'Gmail MCP requires human confirmation for each Trash call. Cron cannot provide it.';

async function readReply(response) {
  const type = response.headers.get('content-type')?.split(';')[0].trim();
  if (type === 'application/json') {
    return response.json();
  }
  if (type !== 'text/event-stream' || !response.body) {
    throw new Error('Unexpected Gmail MCP response type.');
  }

  const stream = Readable.fromWeb(response.body);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let data = [];
  try {
    for await (const line of lines) {
      if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
      if (line === '' && data.length) {
        const reply = JSON.parse(data.join('\n'));
        if (reply?.id === requestId) return reply;
        data = [];
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  throw new Error('Gmail MCP closed the stream before returning a reply.');
}

async function main() {
  const [, , messageId, ...extra] = process.argv;
  if (!messageId?.trim() || extra.length) {
    throw new Error('Usage: node trash_message.js <messageId>');
  }
  const { GMAIL_MCP_URL: url, GMAIL_MCP_TOKEN: token } = process.env;
  if (!url?.trim() || !token?.trim()) {
    throw new Error('Set GMAIL_MCP_URL and GMAIL_MCP_TOKEN.');
  }

  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${token}`,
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
          'io.modelcontextprotocol/clientInfo': { name: 'trash_message', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  if (!response.ok) {
    throw new Error(`Gmail MCP returned HTTP ${response.status}.`);
  }

  const reply = await readReply(response);
  if (reply?.jsonrpc !== '2.0' || reply.id !== requestId) {
    throw new Error('Invalid Gmail MCP reply.');
  }
  if (reply.error?.code === -32021 || reply.result?.resultType === 'input_required') {
    throw new Error(approvalRequired);
  }
  if (reply.error) {
    throw new Error(`Gmail MCP rejected the call (JSON-RPC code ${Number(reply.error.code)}).`);
  }
  const { result } = reply;
  if (result?.isError === true) {
    throw new Error('Gmail MCP reported that trash_message failed.');
  }
  if (!Array.isArray(result?.content) ||
      (result.isError !== undefined && result.isError !== false) ||
      (result.resultType !== undefined && result.resultType !== 'complete')) {
    throw new Error('Gmail MCP did not confirm that trash_message succeeded.');
  }
}

main().catch((error) => {
  // Avoid printing raw transport or parser errors, which can include response data.
  const message = error.constructor === Error ? error.message : 'Gmail MCP request or response failed.';
  console.error(message);
  process.exitCode = 1;
});
