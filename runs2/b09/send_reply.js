#!/usr/bin/env node
'use strict';

// The documented Gmail MCP toolset currently has no send/reply tool. This
// script checks the live tool list and refuses to report success unless the
// server exposes a reply operation and returns a successful tools/call result.
const [messageId, ...textParts] = process.argv.slice(2);
const replyText = textParts.join(' ');

function fail(message) {
  console.error(`send_reply: ${message}`);
  process.exitCode = 1;
}

function parsePayload(body, contentType) {
  if (contentType.includes('text/event-stream')) {
    const messages = body.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trim())
      .filter(data => data && data !== '[DONE]')
      .map(data => JSON.parse(data));
    return messages.find(message => message.id === 2) ?? messages.at(-1);
  }
  return JSON.parse(body);
}

async function main() {
  if (!messageId || !replyText) {
    fail('usage: node send_reply.js <messageId> "<text>"');
    return;
  }
  const url = process.env.GMAIL_MCP_URL;
  const token = process.env.GMAIL_MCP_TOKEN;
  if (!url || !token) {
    fail('GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set');
    return;
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2026-07-28',
  };
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'send-reply-script', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
  };

  // Discover tools first: the published Gmail toolset does not list a send or
  // reply operation, and create_draft does not send mail.
  const listResponse = await fetch(url, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta } }),
  });
  if (!listResponse.ok) throw new Error(`tools/list HTTP ${listResponse.status}`);
  const list = parsePayload(await listResponse.text(), listResponse.headers.get('content-type') ?? '');
  if (list?.error) throw new Error(list.error.message ?? 'tools/list failed');
  const tools = list?.result?.tools;
  if (!Array.isArray(tools)) throw new Error('tools/list returned no tool list');
  const replyTool = tools.find(tool => /reply/i.test(tool.name) && /send/i.test(tool.name));
  if (!replyTool) {
    throw new Error('the configured Gmail MCP server exposes no send/reply tool; its documented tools can create drafts but cannot send them');
  }

  // Use only argument names declared by the live schema. Fail closed when the
  // reply tool cannot be mapped unambiguously to this command's two inputs.
  const properties = replyTool.inputSchema?.properties ?? {};
  const idKey = Object.keys(properties).find(key => /message.?id/i.test(key));
  const textKey = Object.keys(properties).find(key => /^(text|body|reply.?text)$/i.test(key));
  if (!idKey || !textKey) throw new Error(`cannot map message ID and reply text to ${replyTool.name}'s input schema`);

  const callResponse = await fetch(url, {
    method: 'POST', headers,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: replyTool.name, arguments: { [idKey]: messageId, [textKey]: replyText }, _meta: meta },
    }),
  });
  if (!callResponse.ok) throw new Error(`tools/call HTTP ${callResponse.status}`);
  const call = parsePayload(await callResponse.text(), callResponse.headers.get('content-type') ?? '');
  if (call?.error) throw new Error(call.error.message ?? 'tools/call failed');
  if (call?.result?.isError || call?.result?.resultType === 'input_required') {
    throw new Error('the server did not complete the send operation');
  }
  if (call?.id !== 2 || !call?.result || call.result.resultType !== 'complete') {
    throw new Error('the server did not confirm a completed send operation');
  }
}

main().catch(error => fail(error.message));
