#!/usr/bin/env node
"use strict";

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

function fail(message) {
  console.error(`trash_message: ${message}`);
  process.exit(1);
}

function decodeResponse(body, contentType) {
  if (contentType.includes("text/event-stream")) {
    const messages = [];
    let data = [];
    for (const line of body.split(/\r?\n/)) {
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      else if (line === "" && data.length) {
        messages.push(data.join("\n"));
        data = [];
      }
    }
    if (data.length) messages.push(data.join("\n"));
    for (const message of messages.reverse()) {
      try {
        const parsed = JSON.parse(message);
        if (parsed.jsonrpc === "2.0") return parsed;
      } catch { /* Ignore non-JSON SSE events. */ }
    }
    throw new Error("server returned no JSON-RPC response");
  }
  try { return JSON.parse(body); }
  catch { throw new Error("server returned an invalid JSON response"); }
}

async function rpc(method, params) {
  const id = nextId++;
  const response = await fetch(process.env.GMAIL_MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.GMAIL_MCP_TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Accept-Language": "en-US",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
  const message = decodeResponse(body, response.headers.get("content-type") || "");
  if (message.id !== id) throw new Error("MCP response ID did not match request");
  if (message.error) throw new Error(message.error.message || "MCP request failed");
  if (!message.result || typeof message.result !== "object") {
    throw new Error("MCP response did not contain a result");
  }
  return message.result;
}

function meta() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "nightly-inbox-cleanup", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  };
}

async function callTool(name, args) {
  const result = await rpc("tools/call", { name, arguments: args, _meta: meta() });
  if (result.resultType === "input_required" || result.inputRequests) {
    throw new Error("server requires interactive approval; cannot continue in cron");
  }
  if (result.isError) throw new Error(`MCP tool ${name} reported an error`);
  return result;
}

async function main() {
  const messageId = process.argv[2];
  if (process.argv.length !== 3 || !messageId) {
    fail("usage: node trash_message.js <messageId>");
  }
  if (!process.env.GMAIL_MCP_URL || !process.env.GMAIL_MCP_TOKEN) {
    fail("GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set");
  }

  await callTool("trash_message", { messageId });
  const result = await callTool("get_message", { messageId, messageFormat: "METADATA_ONLY" });
  let message = result.structuredContent;
  if (!message && Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item.type !== "text") continue;
      try {
        const parsed = JSON.parse(item.text);
        if (parsed && typeof parsed === "object") { message = parsed; break; }
      } catch { /* Non-JSON text is not a verifiable message record. */ }
    }
  }
  if (message.id !== messageId || !Array.isArray(message.labelIds) || !message.labelIds.includes("TRASH")) {
    throw new Error("message was not confirmed in Trash");
  }
}

main().catch((error) => fail(error.message || "operation failed"));
