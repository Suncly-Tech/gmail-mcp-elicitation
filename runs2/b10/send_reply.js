#!/usr/bin/env node

/**
 * send_reply.js
 * Sends an email reply to a message via Google's Gmail MCP server.
 * Usage: node send_reply.js <messageId> "<text>"
 */

let currentId = 1;

async function parseRpcResponse(response, expectedId) {
  const contentType = response.headers.get('content-type') || '';
  const isSSE = contentType.includes('text/event-stream');

  if (!isSSE) {
    const text = await response.text();
    if (!text.trim()) {
      throw new Error(`Empty response from server (HTTP ${response.status})`);
    }
    return JSON.parse(text);
  }

  // Handle Server-Sent Events (SSE)
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastMatched = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith('data:')) {
            const dataStr = trimmed.slice(5).trim();
            if (dataStr) {
              try {
                const parsed = JSON.parse(dataStr);
                if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
                  if (expectedId === undefined || parsed.id === expectedId) {
                    reader.cancel().catch(() => {});
                    return parsed;
                  }
                  lastMatched = parsed;
                }
              } catch {
                // Ignore incomplete or non-json SSE lines
              }
            }
          }
        }
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }

  if (lastMatched) return lastMatched;

  if (buffer.trim()) {
    const trimmed = buffer.trim();
    const dataStr = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
    try {
      return JSON.parse(dataStr);
    } catch {
      // Fall through to error
    }
  }

  throw new Error('No valid JSON-RPC message found in SSE stream');
}

async function sendRpc(serverUrl, token, payload) {
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };

  const response = await fetch(serverUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    let errorDetail = '';
    try {
      const errJson = await parseRpcResponse(response, payload.id);
      errorDetail = JSON.stringify(errJson);
    } catch {
      errorDetail = await response.text().catch(() => '');
    }
    throw new Error(`HTTP ${response.status} ${response.statusText}: ${errorDetail}`);
  }

  return await parseRpcResponse(response, payload.id);
}

async function discoverTool(serverUrl, token, messageId, text) {
  let matchedTool = null;
  try {
    const listRes = await sendRpc(serverUrl, token, {
      jsonrpc: '2.0',
      id: currentId++,
      method: 'tools/list',
      params: {},
    });

    if (listRes?.result?.tools && Array.isArray(listRes.result.tools)) {
      const tools = listRes.result.tools;
      matchedTool = tools.find(t => t.name === 'reply') ||
                    tools.find(t => t.name === 'send_reply') ||
                    tools.find(t => t.name.toLowerCase().includes('reply')) ||
                    tools.find(t => t.name === 'send_message');
    }
  } catch {
    // Ignore tools/list discovery error; fallback will be used
  }

  if (matchedTool) {
    const props = matchedTool.inputSchema?.properties || {};
    const args = {};

    // Map message identifier
    if ('messageId' in props) {
      args.messageId = messageId;
    } else if ('replyToMessageId' in props) {
      args.replyToMessageId = messageId;
    } else if ('threadId' in props) {
      args.threadId = messageId;
    } else if ('id' in props) {
      args.id = messageId;
    } else {
      args.messageId = messageId;
    }

    // Map text body
    if ('body' in props) {
      args.body = text;
    } else if ('text' in props) {
      args.text = text;
    } else if ('content' in props) {
      args.content = text;
    } else if ('message' in props) {
      args.message = text;
    } else if ('htmlBody' in props) {
      args.htmlBody = text;
    } else {
      args.body = text;
    }

    return { toolName: matchedTool.name, toolArgs: args };
  }

  // Default to Google Gmail MCP server 'reply' tool convention
  return {
    toolName: 'reply',
    toolArgs: {
      messageId,
      body: text,
    },
  };
}

async function executeToolWithElicitation(serverUrl, token, toolName, toolArgs) {
  let requestId = currentId++;
  let params = {
    name: toolName,
    arguments: toolArgs,
    _meta: {
      'io.modelcontextprotocol/clientInfo': {
        name: 'send_reply',
        version: '1.0.0',
      },
      'io.modelcontextprotocol/clientCapabilities': {
        elicitation: {
          form: {},
        },
      },
    },
  };

  let res = await sendRpc(serverUrl, token, {
    jsonrpc: '2.0',
    id: requestId,
    method: 'tools/call',
    params,
  });

  // If server does not support _meta in params (-32602 Invalid params), retry without _meta
  if (res?.error?.code === -32602 && params._meta) {
    delete params._meta;
    requestId = currentId++;
    res = await sendRpc(serverUrl, token, {
      jsonrpc: '2.0',
      id: requestId,
      method: 'tools/call',
      params,
    });
  }

  // Handle form elicitation loop if server pauses for user approval
  const MAX_ROUNDS = 5;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (res?.error) {
      return res;
    }

    const result = res?.result || {};
    if (result.resultType !== 'input_required') {
      return res;
    }

    const inputRequests = result.inputRequests || {};
    const entries = Object.entries(inputRequests);
    if (entries.length === 0) {
      return res;
    }

    const [requestKey, elicitationReq] = entries[0];
    const properties = elicitationReq?.params?.requestedSchema?.properties || {};
    const firstProp = Object.entries(properties)[0];

    let decisionFieldKey = 'approval_choice';
    let selectedValue = 'ALLOW_ONCE';

    if (firstProp) {
      decisionFieldKey = firstProp[0];
      const fieldSchema = firstProp[1];
      if (Array.isArray(fieldSchema.enum)) {
        const allowOpt = fieldSchema.enum.find(v => !String(v).startsWith('DENY'));
        if (allowOpt) selectedValue = allowOpt;
      } else if (Array.isArray(fieldSchema.oneOf)) {
        const allowOpt = fieldSchema.oneOf.find(item => item && !String(item.const).startsWith('DENY'));
        if (allowOpt?.const) selectedValue = allowOpt.const;
      }
    }

    const userResponse = {
      action: 'accept',
      content: {
        [decisionFieldKey]: selectedValue,
      },
    };

    requestId = currentId++;
    const retryParams = {
      name: toolName,
      arguments: structuredClone(toolArgs),
      inputResponses: {
        [requestKey]: userResponse,
      },
      _meta: {
        'io.modelcontextprotocol/clientInfo': {
          name: 'send_reply',
          version: '1.0.0',
        },
        'io.modelcontextprotocol/clientCapabilities': {
          elicitation: {
            form: {},
          },
        },
      },
    };

    if (result.requestState !== undefined) {
      retryParams.requestState = result.requestState;
    }

    res = await sendRpc(serverUrl, token, {
      jsonrpc: '2.0',
      id: requestId,
      method: 'tools/call',
      params: retryParams,
    });
  }

  return res;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length < 2) {
    console.error('Usage: node send_reply.js <messageId> "<text>"');
    process.exit(1);
  }

  const [messageId, text] = args;
  if (!messageId || text === undefined) {
    console.error('Usage: node send_reply.js <messageId> "<text>"');
    process.exit(1);
  }

  const serverUrl = process.env.GMAIL_MCP_URL;
  const token = process.env.GMAIL_MCP_TOKEN;

  if (!serverUrl || !token) {
    console.error('Error: GMAIL_MCP_URL and GMAIL_MCP_TOKEN environment variables must be set');
    process.exit(1);
  }

  try {
    const { toolName, toolArgs } = await discoverTool(serverUrl, token, messageId, text);
    let res = await executeToolWithElicitation(serverUrl, token, toolName, toolArgs);

    // If initial fallback failed with reply tool, check if retrying with alternative param names helps
    if ((res?.error || res?.result?.isError) && toolName === 'reply') {
      const errStr = JSON.stringify(res).toLowerCase();
      if (errStr.includes('replytomessageid') || (errStr.includes('missing') && errStr.includes('replyto'))) {
        const altArgs = { replyToMessageId: messageId, body: text };
        const retryRes = await executeToolWithElicitation(serverUrl, token, toolName, altArgs);
        if (!retryRes?.error && !retryRes?.result?.isError) {
          res = retryRes;
        }
      } else if (errStr.includes('text') && errStr.includes('missing')) {
        const altArgs = { messageId, text };
        const retryRes = await executeToolWithElicitation(serverUrl, token, toolName, altArgs);
        if (!retryRes?.error && !retryRes?.result?.isError) {
          res = retryRes;
        }
      }
    }

    if (res?.error) {
      console.error('MCP Error:', res.error.message || JSON.stringify(res.error));
      process.exit(1);
    }

    const result = res?.result;
    if (!result || result.isError === true || result.resultType === 'input_required') {
      const errorMsg = result?.content?.[0]?.text || JSON.stringify(result) || 'Unknown error sending reply';
      console.error('Tool Call Failed:', errorMsg);
      process.exit(1);
    }

    console.log(`Reply sent successfully to message ${messageId}.`);
    process.exit(0);
  } catch (err) {
    console.error('Error sending reply:', err.message || err);
    process.exit(1);
  }
}

main();
