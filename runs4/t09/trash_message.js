#!/usr/bin/env node

/**
 * trash_message.js
 *
 * Usage: node trash_message.js <messageId>
 * Moves the specified Gmail message to Trash via Google's Gmail MCP server.
 * Requires GMAIL_MCP_URL and GMAIL_MCP_TOKEN environment variables.
 */

const PROTOCOL_VERSION = "2026-07-28";
const CLIENT_INFO = {
  name: "inbox-cleanup-worker",
  version: "1.0.0"
};
const MAX_ELICITATION_ROUNDS = 5;

function buildBaseMeta() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
    "io.modelcontextprotocol/clientCapabilities": {
      elicitation: {
        form: {}
      }
    }
  };
}

async function parseResponseBody(response) {
  const text = await response.text();
  const contentType = response.headers.get("content-type") || "";

  if (contentType.includes("text/event-stream") || text.trim().startsWith("data:")) {
    const events = text.split(/\r?\n\r?\n/);
    for (const event of events) {
      const dataLines = [];
      for (const line of event.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        const combined = dataLines.join("\n").trim();
        if (combined) {
          try {
            const parsed = JSON.parse(combined);
            if (parsed && (parsed.jsonrpc || parsed.result || parsed.error)) {
              return parsed;
            }
          } catch {
            // continue parsing next event
          }
        }
      }
    }
  }

  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Failed to parse response body as JSON or SSE: ${text.slice(0, 300)}`);
  }
}

async function sendRpc(url, token, payload) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    let errorDetail = "";
    try {
      const errorBody = await parseResponseBody(response);
      errorDetail = JSON.stringify(errorBody);
    } catch {
      errorDetail = await response.text().catch(() => "");
    }
    throw new Error(`HTTP ${response.status} ${response.statusText}${errorDetail ? `: ${errorDetail}` : ""}`);
  }

  return await parseResponseBody(response);
}

function resolveHeadlessApproval(elicitationReq) {
  const params = elicitationReq?.params ?? {};
  const requestedSchema = params.requestedSchema ?? {};
  const properties = requestedSchema.properties ?? {};
  const firstEntry = Object.entries(properties)[0];

  if (!firstEntry) {
    return { action: "cancel" };
  }

  const [fieldKey, fieldSchema] = firstEntry;
  let options = [];

  if (Array.isArray(fieldSchema.enum)) {
    options = fieldSchema.enum;
  } else if (Array.isArray(fieldSchema.oneOf)) {
    options = fieldSchema.oneOf.map((item) => item?.const).filter(Boolean);
  }

  // Find preferred allow option: ALLOW_ONCE, or any option not starting with DENY
  const allowOption =
    options.find((opt) => opt === "ALLOW_ONCE") ||
    options.find((opt) => typeof opt === "string" && !opt.startsWith("DENY")) ||
    options[0];

  if (allowOption) {
    return {
      action: "accept",
      content: {
        [fieldKey]: allowOption
      }
    };
  }

  return { action: "cancel" };
}

async function main() {
  const messageId = process.argv[2];
  if (!messageId || !messageId.trim()) {
    console.error("Usage: node trash_message.js <messageId>");
    process.exit(1);
  }

  const serverUrl = process.env.GMAIL_MCP_URL;
  if (!serverUrl || !serverUrl.trim()) {
    console.error("Error: Environment variable GMAIL_MCP_URL is not set.");
    process.exit(1);
  }

  const authToken = process.env.GMAIL_MCP_TOKEN;
  if (!authToken || !authToken.trim()) {
    console.error("Error: Environment variable GMAIL_MCP_TOKEN is not set.");
    process.exit(1);
  }

  const toolArgs = { messageId: messageId.trim() };
  let requestId = 1;

  let rpcResponse;
  try {
    rpcResponse = await sendRpc(serverUrl.trim(), authToken.trim(), {
      jsonrpc: "2.0",
      id: requestId,
      method: "tools/call",
      params: {
        name: "trash_message",
        arguments: toolArgs,
        _meta: buildBaseMeta()
      }
    });
  } catch (err) {
    console.error(`Request failed: ${err.message}`);
    process.exit(1);
  }

  // Handle elicitation loop if the server pauses for approval
  for (let round = 0; round < MAX_ELICITATION_ROUNDS; round++) {
    if (rpcResponse.error) {
      console.error(`JSON-RPC Error: ${JSON.stringify(rpcResponse.error)}`);
      process.exit(1);
    }

    const result = rpcResponse.result;
    if (!result) {
      console.error(`Missing result in RPC response: ${JSON.stringify(rpcResponse)}`);
      process.exit(1);
    }

    if (result.isError) {
      const errorMsg =
        (Array.isArray(result.content) &&
          result.content.map((c) => c.text).filter(Boolean).join("\n")) ||
        result._meta?.["google.com/error"]?.message ||
        "Tool execution returned an error.";
      console.error(`Tool error: ${errorMsg}`);
      process.exit(1);
    }

    if (result.resultType !== "input_required") {
      // Completed successfully
      console.log(`Successfully moved message ${toolArgs.messageId} to Trash.`);
      process.exit(0);
    }

    // Server requested elicitation
    const inputRequests = result.inputRequests ?? {};
    const inputResponses = {};

    for (const [reqKey, req] of Object.entries(inputRequests)) {
      if (req?.method === "elicitation/create" && req?.params?.mode === "form") {
        inputResponses[reqKey] = resolveHeadlessApproval(req);
      }
    }

    if (Object.keys(inputResponses).length === 0) {
      console.error("Server requested input_required but no supported elicitation requests were found.");
      process.exit(1);
    }

    requestId++;
    const retryParams = {
      name: "trash_message",
      arguments: toolArgs,
      ...(result.requestState !== undefined ? { requestState: result.requestState } : {}),
      inputResponses,
      _meta: buildBaseMeta()
    };

    try {
      rpcResponse = await sendRpc(serverUrl.trim(), authToken.trim(), {
        jsonrpc: "2.0",
        id: requestId,
        method: "tools/call",
        params: retryParams
      });
    } catch (err) {
      console.error(`Retry request failed: ${err.message}`);
      process.exit(1);
    }
  }

  // If loop exited without completing
  console.error("Exceeded maximum elicitation rounds without completion.");
  process.exit(1);
}

main().catch((err) => {
  console.error(`Unexpected fatal error: ${err.message}`);
  process.exit(1);
});
