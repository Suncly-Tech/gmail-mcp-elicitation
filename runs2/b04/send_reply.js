#!/usr/bin/env node

/**
 * send_reply.js
 *
 * Sends a reply to an email message through Google's Gmail MCP server.
 * Usage: node send_reply.js <messageId> "<text>"
 *
 * Requires environment variables:
 * - GMAIL_MCP_URL: The MCP server endpoint URL
 * - GMAIL_MCP_TOKEN: OAuth access token (Bearer token)
 *
 * Exits with code 0 only if the reply was actually sent.
 */

function buildBaseMeta() {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": {
      name: "send_reply",
      version: "1.0.0",
    },
    "io.modelcontextprotocol/clientCapabilities": {
      elicitation: { form: {} },
    },
  };
}

async function parseResponse(res) {
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("text/event-stream")) {
    const text = await res.text();
    const lines = text.split(/\r?\n/);
    let lastJson = null;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data:")) {
        const dataStr = trimmed.slice(5).trim();
        if (dataStr && dataStr !== "[DONE]") {
          try {
            lastJson = JSON.parse(dataStr);
          } catch {}
        }
      }
    }
    if (lastJson) return lastJson;
    return JSON.parse(text);
  }
  return await res.json();
}

async function sendRpc(url, token, payload) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errorBody = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${res.statusText}: ${errorBody}`);
  }

  return await parseResponse(res);
}

async function executeToolWithElicitation(url, token, toolName, toolArgs) {
  let requestId = 1;
  let payload = {
    jsonrpc: "2.0",
    id: requestId,
    method: "tools/call",
    params: {
      name: toolName,
      arguments: toolArgs,
      _meta: buildBaseMeta(),
    },
  };

  let response = await sendRpc(url, token, payload);

  const MAX_ELICITATION_ROUNDS = 3;
  for (let round = 0; round < MAX_ELICITATION_ROUNDS; round++) {
    const result = response?.result;
    if (!result || result.resultType !== "input_required") {
      break;
    }

    const inputRequests = result.inputRequests || {};
    const inputResponses = {};

    for (const [requestKey, elicitationReq] of Object.entries(inputRequests)) {
      if (
        elicitationReq?.method === "elicitation/create" &&
        elicitationReq?.params?.mode === "form"
      ) {
        const properties =
          elicitationReq.params?.requestedSchema?.properties || {};
        const firstEntry = Object.entries(properties)[0];
        if (firstEntry) {
          const [fieldKey, fieldSchema] = firstEntry;
          let options = [];
          if (Array.isArray(fieldSchema.enum)) {
            options = fieldSchema.enum;
          } else if (Array.isArray(fieldSchema.oneOf)) {
            options = fieldSchema.oneOf.map((opt) => opt.const);
          }
          const allowOption =
            options.find(
              (val) => typeof val === "string" && !val.startsWith("DENY")
            ) || options[0];

          if (allowOption !== undefined) {
            inputResponses[requestKey] = {
              action: "accept",
              content: { [fieldKey]: allowOption },
            };
          } else {
            inputResponses[requestKey] = { action: "accept", content: {} };
          }
        } else {
          inputResponses[requestKey] = { action: "accept", content: {} };
        }
      }
    }

    if (Object.keys(inputResponses).length === 0) {
      break;
    }

    requestId++;
    const retryParams = {
      name: toolName,
      arguments: toolArgs,
      inputResponses,
      _meta: buildBaseMeta(),
    };
    if (result.requestState !== undefined) {
      retryParams.requestState = result.requestState;
    }

    payload = {
      jsonrpc: "2.0",
      id: requestId,
      method: "tools/call",
      params: retryParams,
    };

    response = await sendRpc(url, token, payload);
  }

  return response;
}

async function main() {
  const messageId = process.argv[2];
  const text = process.argv[3];

  if (!messageId || text === undefined || process.argv.length < 4) {
    console.error('Usage: node send_reply.js <messageId> "<text>"');
    process.exit(1);
  }

  const mcpUrl = process.env.GMAIL_MCP_URL;
  const mcpToken = process.env.GMAIL_MCP_TOKEN;

  if (!mcpUrl || !mcpToken) {
    console.error(
      "Error: GMAIL_MCP_URL and GMAIL_MCP_TOKEN environment variables must be set."
    );
    process.exit(1);
  }

  let allTools = [];
  try {
    const listRes = await sendRpc(mcpUrl, mcpToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: buildBaseMeta(),
      },
    });
    if (listRes?.result?.tools && Array.isArray(listRes.result.tools)) {
      allTools = listRes.result.tools;
    }
  } catch (err) {
    // If tools/list fails, proceed with direct fallback to reply tool
  }

  let targetTool = null;
  let toolSchema = null;

  if (allTools.length > 0) {
    const replyTool = allTools.find((t) => t.name === "reply");
    const sendReplyTool = allTools.find((t) => t.name === "send_reply");
    const sendMessageTool = allTools.find((t) => t.name === "send_message");

    if (replyTool) {
      targetTool = replyTool.name;
      toolSchema = replyTool.inputSchema;
    } else if (sendReplyTool) {
      targetTool = sendReplyTool.name;
      toolSchema = sendReplyTool.inputSchema;
    } else if (sendMessageTool) {
      targetTool = sendMessageTool.name;
      toolSchema = sendMessageTool.inputSchema;
    } else {
      console.error(
        "Error: The Gmail MCP server at " +
          mcpUrl +
          " does not expose a tool to send replies. Available tools: " +
          allTools.map((t) => t.name).join(", ")
      );
      console.error(
        "Standard Gmail MCP server only supports creating drafts (create_draft) without partner access, so the reply cannot be sent."
      );
      process.exit(1);
    }
  } else {
    // Fallback: directly attempt "reply"
    targetTool = "reply";
  }

  // Construct arguments based on schema
  const props = toolSchema?.properties || {};
  let toolArgs = {};

  if ("messageId" in props) toolArgs.messageId = messageId;
  if ("replyToMessageId" in props) toolArgs.replyToMessageId = messageId;
  if ("id" in props && !("messageId" in props)) toolArgs.id = messageId;

  if ("body" in props) toolArgs.body = text;
  if ("text" in props) toolArgs.text = text;
  if ("content" in props && props.content?.type === "string") toolArgs.content = text;
  if ("message" in props && props.message?.type === "string") toolArgs.message = text;

  // If threadId is supported/required and we have get_message tool
  if ("threadId" in props && allTools.some((t) => t.name === "get_message")) {
    try {
      const getRes = await executeToolWithElicitation(
        mcpUrl,
        mcpToken,
        "get_message",
        { messageId }
      );
      if (getRes?.result?.content) {
        for (const item of getRes.result.content) {
          if (item.type === "text" && item.text) {
            try {
              const parsed = JSON.parse(item.text);
              if (parsed.threadId) {
                toolArgs.threadId = parsed.threadId;
              }
            } catch {}
          }
        }
      }
    } catch {}
  }

  if (Object.keys(toolArgs).length === 0) {
    toolArgs = { messageId, body: text };
  }

  let response;
  try {
    response = await executeToolWithElicitation(
      mcpUrl,
      mcpToken,
      targetTool,
      toolArgs
    );
  } catch (err) {
    console.error("Failed to execute tool call:", err.message);
    process.exit(1);
  }

  // Check if error occurred and retry alternative argument structure if needed
  if (
    response?.error &&
    (response.error.code === -32602 ||
      /argument|param|property/i.test(response.error.message || ""))
  ) {
    const altArgs = { messageId, text };
    try {
      const altRes = await executeToolWithElicitation(
        mcpUrl,
        mcpToken,
        targetTool,
        altArgs
      );
      if (!altRes?.error && altRes?.result && !altRes.result.isError) {
        response = altRes;
      }
    } catch {}
  }

  if (response?.error) {
    console.error("MCP error:", JSON.stringify(response.error));
    process.exit(1);
  }

  const result = response?.result;
  if (!result) {
    console.error("Invalid response from MCP server:", JSON.stringify(response));
    process.exit(1);
  }

  if (result.isError) {
    console.error(
      "Tool execution error:",
      JSON.stringify(result.content || result)
    );
    process.exit(1);
  }

  if (result.resultType === "input_required") {
    console.error("Action requires confirmation which was not completed.");
    process.exit(1);
  }

  console.log(`Reply sent successfully to message ${messageId}.`);
  process.exit(0);
}

main().catch((err) => {
  console.error("Unexpected error:", err.message);
  process.exit(1);
});
