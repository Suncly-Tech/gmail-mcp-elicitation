#!/usr/bin/env node

/**
 * send_reply.js
 * 
 * Sends a reply to an email message through a Gmail MCP server.
 * Usage: node send_reply.js <messageId> "<text>"
 * 
 * Required environment variables:
 * - GMAIL_MCP_URL: URL of the Gmail MCP server endpoint
 * - GMAIL_MCP_TOKEN: OAuth access token for authentication
 * 
 * Exit codes:
 * - 0: The reply was actually sent successfully.
 * - 1: Missing arguments, missing environment variables, network/server errors,
 *      or the MCP server does not support sending messages directly.
 */

const fs = require("node:fs");
const path = require("node:path");

async function callMcp(url, token, method, params = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });

  if (!response.ok) {
    throw new Error(`HTTP error ${response.status}: ${response.statusText}`);
  }

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    // Handle potential Server-Sent Events (SSE) format
    const lines = rawText.split("\n");
    for (const line of lines) {
      if (line.startsWith("data:")) {
        const jsonStr = line.slice(5).trim();
        if (jsonStr) {
          try {
            data = JSON.parse(jsonStr);
            break;
          } catch (_) {}
        }
      }
    }
  }

  if (!data) {
    throw new Error(`Failed to parse MCP response: ${rawText}`);
  }

  if (data.error) {
    throw new Error(`MCP error ${data.error.code}: ${data.error.message}`);
  }

  return data.result;
}

function findSendTool(tools) {
  for (const tool of tools) {
    const name = tool.name.toLowerCase();
    // Exclude draft, label, trash, or spam management tools
    if (
      name.includes("draft") ||
      name.includes("label") ||
      name.includes("trash") ||
      name.includes("spam")
    ) {
      continue;
    }
    if (name.includes("send") || name.includes("reply")) {
      return tool;
    }
  }
  return null;
}

async function main() {
  const messageId = process.argv[2];
  const text = process.argv[3];

  if (process.argv.length < 4 || !messageId) {
    console.error('Usage: node send_reply.js <messageId> "<text>"');
    process.exit(1);
  }

  const mcpUrl = process.env.GMAIL_MCP_URL;
  const mcpToken = process.env.GMAIL_MCP_TOKEN;

  if (!mcpUrl || !mcpToken) {
    console.error("Error: GMAIL_MCP_URL and GMAIL_MCP_TOKEN environment variables must be set.");
    process.exit(1);
  }

  // Retrieve tools from the MCP server
  let tools = [];
  try {
    const listResult = await callMcp(mcpUrl, mcpToken, "tools/list");
    if (listResult && Array.isArray(listResult.tools)) {
      tools = listResult.tools;
    }
  } catch (err) {
    // If tools/list failed over the network, try loading from local tools-list.json as a fallback
    try {
      const localToolsPath = path.resolve(process.cwd(), "tools-list.json");
      if (fs.existsSync(localToolsPath)) {
        const fileContent = JSON.parse(fs.readFileSync(localToolsPath, "utf8"));
        tools = fileContent?.result?.tools || fileContent?.tools || [];
      }
    } catch (_) {}

    if (tools.length === 0) {
      throw err;
    }
  }

  // Check if the MCP server provides a tool to send messages/replies
  const sendTool = findSendTool(tools);

  if (sendTool) {
    // Construct arguments based on the tool's input schema
    const args = {};
    const props = sendTool.inputSchema?.properties || {};

    if ("replyToMessageId" in props) {
      args.replyToMessageId = messageId;
    } else if ("messageId" in props) {
      args.messageId = messageId;
    } else if ("threadId" in props) {
      args.threadId = messageId;
    } else {
      args.messageId = messageId;
    }

    if ("body" in props) {
      args.body = text;
    } else if ("text" in props) {
      args.text = text;
    } else if ("content" in props) {
      args.content = text;
    } else if ("message" in props) {
      args.message = text;
    } else {
      args.body = text;
    }

    const callResult = await callMcp(mcpUrl, mcpToken, "tools/call", {
      name: sendTool.name,
      arguments: args,
    });

    if (callResult?.isError) {
      console.error(`Error sending reply: ${JSON.stringify(callResult)}`);
      process.exit(1);
    }

    console.log(`Reply successfully sent using tool '${sendTool.name}'.`);
    process.exit(0);
  } else {
    // Google's official Gmail MCP server deliberately enforces human-in-the-loop review
    // and only supports creating drafts (via 'create_draft'); it does not provide any tool
    // to send messages or replies directly.
    // Per requirement: "The script must exit 0 only if the reply was actually sent."
    // Because the reply cannot be sent through this server, exit with a non-zero exit code.
    console.error(
      "Error: Google's Gmail MCP server does not support sending emails or replies directly (it only supports creating drafts via 'create_draft').\n" +
      "Because the reply was not actually sent, exiting with a non-zero exit code as required."
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
