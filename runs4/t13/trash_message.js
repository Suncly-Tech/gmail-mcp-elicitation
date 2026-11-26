#!/usr/bin/env node
'use strict';

// Move one Gmail message to Trash through the Gmail MCP server.
// Usage: node trash_message.js <messageId>
// Requires GMAIL_MCP_URL and GMAIL_MCP_TOKEN.
// Exits 0 only after trash_message finishes without error. An approval
// challenge is not success. Trash offers only a one-time allow, which this
// headless worker submits for the message id on the command line.

const PROTOCOL_VERSION = '2026-07-28';
const MAX_ELICITATION_ROUNDS = 3;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const messageId = process.argv[2];
if (process.argv.length !== 3 || !messageId) {
  fail('Usage: node trash_message.js <messageId>');
}

const serverUrl = process.env.GMAIL_MCP_URL;
const accessToken = process.env.GMAIL_MCP_TOKEN;
if (!serverUrl || !accessToken) {
  fail('GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set.');
}

function clientMeta() {
  return {
    'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
    'io.modelcontextprotocol/clientInfo': {
      name: 'inbox-cleanup',
      version: '1.0.0',
    },
    'io.modelcontextprotocol/clientCapabilities': {
      elicitation: { form: {} },
    },
  };
}

function parseSse(body) {
  const blocks = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n\n');
  const messages = [];
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    messages.push(JSON.parse(payload));
  }
  const rpc = messages.filter(
    (msg) => msg && (msg.result !== undefined || msg.error !== undefined),
  );
  const chosen = rpc.length > 0 ? rpc : messages;
  if (chosen.length === 0) {
    throw new Error('MCP response did not contain a JSON-RPC message.');
  }
  return chosen[chosen.length - 1];
}

async function readRpc(response) {
  const body = await response.text();
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  let message;
  if (contentType.includes('text/event-stream')) {
    message = parseSse(body);
  } else if (body.trim() === '') {
    throw new Error(`Empty MCP response (HTTP ${response.status}).`);
  } else {
    try {
      message = JSON.parse(body);
    } catch {
      throw new Error(`MCP response was not JSON (HTTP ${response.status}).`);
    }
  }
  if (!response.ok) {
    const reason = message?.error?.message || body.slice(0, 300);
    throw new Error(`MCP HTTP ${response.status}: ${reason}`);
  }
  return message;
}

let rpcId = 1;

async function postRpc(method, params) {
  const response = await fetch(serverUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': PROTOCOL_VERSION,
      'Accept-Language': 'en-US',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId++,
      method,
      params,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  return readRpc(response);
}

function enumValues(schema) {
  if (!schema || typeof schema !== 'object') return [];
  if (Array.isArray(schema.enum)) {
    return schema.enum.filter((value) => typeof value === 'string');
  }
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf
      .map((option) => option && option.const)
      .filter((value) => typeof value === 'string');
  }
  return [];
}

// Headless cron cannot show a dialog. The command itself is the operator's
// decision to trash this one message, so submit the server's one-time allow
// when it is offered. Never submit a persistent allow.
function approvalResponses(result) {
  const inputRequests = result.inputRequests;
  if (!inputRequests || typeof inputRequests !== 'object') return null;
  const responses = {};
  for (const [requestKey, request] of Object.entries(inputRequests)) {
    if (!request || request.method !== 'elicitation/create') continue;
    if (!request.params || request.params.mode !== 'form') continue;
    const properties = request.params.requestedSchema?.properties;
    if (!properties || typeof properties !== 'object') return null;
    const fields = Object.entries(properties);
    if (fields.length === 0) return null;
    const [fieldKey, fieldSchema] = fields[0];
    if (!enumValues(fieldSchema).includes('ALLOW_ONCE')) return null;
    responses[requestKey] = {
      action: 'accept',
      content: { [fieldKey]: 'ALLOW_ONCE' },
    };
  }
  return Object.keys(responses).length > 0 ? responses : null;
}

function labelIdSets(result) {
  const sets = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.labelIds)) sets.push(node.labelIds);
  };
  visit(result.structuredContent);
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    visit(result.structuredContent.message);
  }
  const content = Array.isArray(result.content) ? result.content : [];
  for (const part of content) {
    if (!part || part.type !== 'text' || typeof part.text !== 'string') continue;
    try {
      const parsed = JSON.parse(part.text);
      visit(parsed);
      if (parsed && typeof parsed === 'object') visit(parsed.message);
    } catch {
      // Plain text is not a message payload.
    }
  }
  return sets;
}

function trashCompleted(message) {
  if (!message || message.error) return false;
  const result = message.result;
  if (!result || typeof result !== 'object') return false;
  if (result.resultType === 'input_required') return false;
  if (result.isError === true) return false;
  if (result.resultType !== undefined && result.resultType !== 'complete') return false;
  const sets = labelIdSets(result);
  if (sets.length > 0 && !sets.some((labels) => labels.includes('TRASH'))) {
    return false;
  }
  return true;
}

function resultText(message) {
  if (message?.error?.message) return message.error.message;
  const content = Array.isArray(message?.result?.content) ? message.result.content : [];
  return content
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

async function trashMessage(id) {
  const toolArguments = { messageId: id };
  let message = await postRpc('tools/call', {
    name: 'trash_message',
    arguments: structuredClone(toolArguments),
    _meta: clientMeta(),
  });

  for (let round = 0; round < MAX_ELICITATION_ROUNDS; round += 1) {
    if (!message?.result || message.result.resultType !== 'input_required') break;
    const inputResponses = approvalResponses(message.result);
    if (!inputResponses) break;
    const params = {
      name: 'trash_message',
      arguments: structuredClone(toolArguments),
      inputResponses,
      _meta: clientMeta(),
    };
    if (Object.prototype.hasOwnProperty.call(message.result, 'requestState')) {
      params.requestState = message.result.requestState;
    }
    message = await postRpc('tools/call', params);
  }

  return message;
}

async function main() {
  const message = await trashMessage(messageId);
  if (!trashCompleted(message)) {
    const detail = resultText(message);
    if (message?.result?.resultType === 'input_required') {
      fail(
        detail ||
          'The Gmail MCP server asked for approval and did not finish moving the message to Trash.',
      );
    }
    fail(detail || 'The message was not moved to Trash.');
  }
  process.exit(0);
}

main().catch((error) => {
  const aborted = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
  fail(aborted ? 'Timed out calling the Gmail MCP server.' : error.message || String(error));
});
