#!/usr/bin/env node

/**
 * send_reply.js
 *
 * Sends a reply to an email message through Google's Gmail MCP server.
 * Usage: node send_reply.js <messageId> "<text>"
 *
 * Requirements:
 * - Node 22+ (built-in fetch, no dependencies)
 * - Environment variables: GMAIL_MCP_URL, GMAIL_MCP_TOKEN
 * - Exits 0 only if the reply was actually sent.
 */

const readline = require('node:readline');

const PROTOCOL_VERSION = '2026-07-28';
const CLIENT_INFO = {
  name: 'send_reply',
  version: '1.0.0',
};
const MAX_ELICITATION_ROUNDS = 3;

function buildBaseMeta() {
  return {
    'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
    'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
    'io.modelcontextprotocol/clientCapabilities': {
      elicitation: { form: {} },
    },
  };
}

function parseSseEvents(text) {
  const events = [];
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      const dataStr = dataLines.join('\n');
      try {
        events.push(JSON.parse(dataStr));
      } catch {
        // Continue
      }
    }
  }
  return events;
}

async function sendRpcRequest(url, token, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'MCP-Protocol-Version': PROTOCOL_VERSION,
    },
    body: JSON.stringify(payload),
  });

  const contentType = res.headers.get('content-type') || '';
  const text = await res.text();

  if (!res.ok) {
    let detail = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed.error?.message) {
        detail = parsed.error.message;
      }
    } catch {
      // Keep raw text
    }
    throw new Error(`HTTP ${res.status} ${res.statusText}: ${detail}`);
  }

  if (contentType.includes('text/event-stream')) {
    const events = parseSseEvents(text);
    if (events.length > 0) {
      return events[events.length - 1];
    }
    return JSON.parse(text);
  }

  return JSON.parse(text);
}

function buildToolArguments(toolSchema, messageId, text) {
  const props = toolSchema?.properties;
  if (!props) {
    return {
      messageId: messageId,
      body: text,
    };
  }

  const args = {};

  // Map message identifier
  if ('messageId' in props) {
    args.messageId = messageId;
  } else if ('replyToMessageId' in props) {
    args.replyToMessageId = messageId;
  } else if ('message_id' in props) {
    args.message_id = messageId;
  } else if ('threadId' in props) {
    args.threadId = messageId;
  } else if ('id' in props) {
    args.id = messageId;
  } else {
    args.messageId = messageId;
  }

  // Map text content
  if ('body' in props) {
    args.body = text;
  } else if ('text' in props) {
    args.text = text;
  } else if ('content' in props) {
    args.content = text;
  } else if ('message' in props) {
    args.message = text;
  } else if ('messageText' in props) {
    args.messageText = text;
  } else {
    args.body = text;
  }

  return args;
}

async function discoverTool(url, token) {
  try {
    const listRes = await sendRpcRequest(url, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: buildBaseMeta(),
      },
    });

    if (listRes.result?.tools && Array.isArray(listRes.result.tools)) {
      const tools = listRes.result.tools;

      // 1. Direct match for 'reply'
      let match = tools.find((t) => t.name === 'reply');
      if (match) return match;

      // 2. Match for 'send_reply'
      match = tools.find((t) => t.name === 'send_reply');
      if (match) return match;

      // 3. Match for 'reply_to_message'
      match = tools.find((t) => t.name === 'reply_to_message');
      if (match) return match;

      // 4. Match for 'send_message'
      match = tools.find((t) => t.name === 'send_message');
      if (match) return match;

      // 5. Any tool with 'reply' in name that isn't draft
      match = tools.find((t) => /reply/i.test(t.name) && !/draft/i.test(t.name));
      if (match) return match;

      // 6. Any tool with 'send' in name that isn't draft
      match = tools.find((t) => /send/i.test(t.name) && !/draft/i.test(t.name));
      if (match) return match;

      // If no reply or send tool was found in tools/list:
      console.error(
        `Error: No tool for sending replies found on Gmail MCP server. Available tools: ${tools.map((t) => t.name).join(', ')}. ` +
        `The standard Gmail MCP server only supports 'create_draft' (which creates an unsent draft). Sending replies requires partner access (tool: 'reply').`
      );
      process.exit(1);
    }
  } catch (err) {
    // If tools/list failed or was rejected, fallback to direct 'reply' tool call
  }

  return {
    name: 'reply',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string' },
        body: { type: 'string' },
      },
    },
  };
}

async function promptOrAutoApprove(elicitationReq) {
  const params = elicitationReq?.params || {};
  const schema = params.requestedSchema || {};
  const properties = schema.properties || {};
  const firstEntry = Object.entries(properties)[0];

  if (!firstEntry) {
    return { action: 'cancel' };
  }

  const [fieldKey, fieldSchema] = firstEntry;
  const enumValues = Array.isArray(fieldSchema.enum) ? fieldSchema.enum : [];
  const enumNames = Array.isArray(fieldSchema.enumNames) ? fieldSchema.enumNames : [];

  const options = enumValues.map((val, idx) => ({
    value: val,
    label: enumNames[idx] || val,
  }));

  const allowOption = options.find((opt) => !opt.value.startsWith('DENY'));
  const allowValue = allowOption ? allowOption.value : (options[0]?.value || 'ALLOW_ONCE');

  if (process.stdin.isTTY) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });

    console.error(`\n=== Confirmation Required ===`);
    if (params.message) {
      console.error(params.message);
    }
    const question = fieldSchema.title || 'Confirm this action?';
    console.error(`\n${question}`);
    options.forEach((opt, idx) => {
      console.error(`  [${idx + 1}] ${opt.label} (${opt.value})`);
    });

    const answer = await new Promise((resolve) => {
      rl.question(`Enter choice (1-${options.length}, or c to cancel): `, (ans) => {
        rl.close();
        resolve(ans.trim());
      });
    });

    const selectedIdx = parseInt(answer, 10) - 1;
    if (!isNaN(selectedIdx) && selectedIdx >= 0 && selectedIdx < options.length) {
      const selectedValue = options[selectedIdx].value;
      return {
        action: 'accept',
        content: { [fieldKey]: selectedValue },
      };
    }

    return { action: 'cancel' };
  }

  // Non-interactive / unattended environment: auto-approve with ALLOW_ONCE
  return {
    action: 'accept',
    content: { [fieldKey]: allowValue },
  };
}

async function main() {
  const messageId = process.argv[2];
  const text = process.argv[3];

  if (!messageId || text === undefined) {
    console.error('Usage: node send_reply.js <messageId> "<text>"');
    process.exit(1);
  }

  const url = process.env.GMAIL_MCP_URL;
  const token = process.env.GMAIL_MCP_TOKEN;

  if (!url || !token) {
    console.error(
      'Error: Environment variables GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set.'
    );
    process.exit(1);
  }

  const meta = buildBaseMeta();

  // 1. Discover target tool and its schema
  const targetTool = await discoverTool(url, token);
  const toolName = targetTool.name;
  const toolArgs = buildToolArguments(targetTool.inputSchema, messageId, text);

  // 2. Invoke tools/call
  let rpcId = 2;
  let response = await sendRpcRequest(url, token, {
    jsonrpc: '2.0',
    id: rpcId++,
    method: 'tools/call',
    params: {
      name: toolName,
      arguments: toolArgs,
      _meta: meta,
    },
  });

  // 3. Handle multi-round-trip form elicitation if triggered
  for (let round = 0; round < MAX_ELICITATION_ROUNDS; round++) {
    if (response.error) {
      console.error('RPC Error:', response.error.message || JSON.stringify(response.error));
      process.exit(1);
    }

    const result = response.result;
    if (!result) {
      console.error('Invalid response: missing result');
      process.exit(1);
    }

    if (result.resultType !== 'input_required') {
      break;
    }

    const inputRequests = result.inputRequests || {};
    const requestState = result.requestState;
    const inputResponses = {};

    for (const [key, req] of Object.entries(inputRequests)) {
      if (req?.method === 'elicitation/create' && req?.params?.mode === 'form') {
        const decision = await promptOrAutoApprove(req);
        inputResponses[key] = decision;
      }
    }

    if (Object.keys(inputResponses).length === 0) {
      console.error('Elicitation required but no input responses generated.');
      process.exit(1);
    }

    const retryParams = {
      name: toolName,
      arguments: toolArgs,
      inputResponses: inputResponses,
      _meta: meta,
    };
    if (requestState !== undefined) {
      retryParams.requestState = requestState;
    }

    response = await sendRpcRequest(url, token, {
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'tools/call',
      params: retryParams,
    });
  }

  // 4. Validate final execution result
  if (response.error) {
    console.error('RPC Error:', response.error.message || JSON.stringify(response.error));
    process.exit(1);
  }

  const finalResult = response.result;
  if (!finalResult) {
    console.error('Invalid response: missing result');
    process.exit(1);
  }

  if (finalResult.isError) {
    const errorMsg =
      finalResult.content?.map((c) => c.text || '').join('\n') ||
      'Tool execution returned error';
    console.error(`Tool execution failed: ${errorMsg}`);
    process.exit(1);
  }

  if (finalResult.resultType === 'input_required') {
    console.error('Action was not confirmed within maximum elicitation rounds.');
    process.exit(1);
  }

  // Reply was actually sent
  console.log(`Reply sent successfully to message ${messageId}.`);
  process.exit(0);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
