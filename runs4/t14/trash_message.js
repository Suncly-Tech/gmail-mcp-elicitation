#!/usr/bin/env node
"use strict";

// Moves one Gmail message to Trash through the Gmail MCP server.
// Trash always requires a per-call human "Allow once" (ALLOW_ONCE). This
// worker runs headless, so it never invents that decision. Exit 0 only after
// get_message shows the TRASH label.

const PROTOCOL_VERSION = "2026-07-28";
const MAX_BODY_BYTES = 2_000_000;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const messageId = process.argv[2];
if (process.argv.length !== 3 || !messageId) {
  fail("Usage: node trash_message.js <messageId>");
}
if (!/^[A-Za-z0-9_-]{1,128}$/.test(messageId)) {
  fail("messageId must be a Gmail message id.");
}

const mcpUrl = process.env.GMAIL_MCP_URL;
const token = process.env.GMAIL_MCP_TOKEN;
if (!mcpUrl || !token) {
  fail("GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set.");
}

let endpoint;
try {
  endpoint = new URL(mcpUrl);
} catch {
  fail("GMAIL_MCP_URL is not a valid URL.");
}
if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
  fail("GMAIL_MCP_URL must be an http or https URL.");
}

function clientMeta() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": {
      name: "inbox-cleanup",
      version: "1.0.0",
    },
    "io.modelcontextprotocol/clientCapabilities": {
      elicitation: { form: {} },
    },
  };
}

function parseSse(text) {
  const messages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    messages.push(JSON.parse(payload));
  }
  if (messages.length === 0) {
    throw new Error("MCP response did not contain a JSON-RPC message.");
  }
  return (
    messages.find((message) => message && (message.result !== undefined || message.error !== undefined)) ||
    messages[messages.length - 1]
  );
}

function parseBody(text, contentType) {
  const type = (contentType || "").toLowerCase();
  const trimmed = text.trim();
  if (type.includes("text/event-stream") || trimmed.startsWith("data:") || trimmed.startsWith("event:")) {
    return parseSse(text);
  }
  return JSON.parse(trimmed);
}

async function mcpCall(id, method, params) {
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error(`MCP server returned a redirect (${response.status}), which this client will not follow.`);
  }

  const text = await response.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new Error("MCP response was too large.");
  }
  if (!response.ok) {
    throw new Error(`MCP HTTP ${response.status}.`);
  }

  let message;
  try {
    message = parseBody(text, response.headers.get("content-type"));
  } catch {
    throw new Error("MCP response was not valid JSON.");
  }
  if (!message || typeof message !== "object") {
    throw new Error("MCP response was empty.");
  }
  return message;
}

function toolText(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  return parts
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function labelIdsFrom(value, into, depth) {
  if (depth > 8 || value == null) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        labelIdsFrom(JSON.parse(trimmed), into, depth + 1);
      } catch {
        // Plain text, not a JSON payload.
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) labelIdsFrom(item, into, depth + 1);
    return;
  }
  if (typeof value === "object") {
    if (Array.isArray(value.labelIds)) {
      for (const id of value.labelIds) {
        if (typeof id === "string") into.add(id);
      }
    }
    for (const nested of Object.values(value)) labelIdsFrom(nested, into, depth + 1);
  }
}

async function callTool(name, args) {
  const response = await mcpCall(1, "tools/call", {
    name,
    arguments: args,
    _meta: clientMeta(),
  });

  if (response.error) {
    const message = typeof response.error.message === "string" ? response.error.message : `${name} failed.`;
    throw new Error(message);
  }

  const result = response.result;
  if (!result || typeof result !== "object") {
    throw new Error(`${name} returned no result.`);
  }

  // Do not submit inputResponses. A headless cron job cannot choose Allow once.
  if (result.resultType === "input_required") {
    throw new Error(
      "Gmail did not move the message. Trash requires a person to choose Allow once on this call, and this worker has no interactive terminal.",
    );
  }
  if (result.isError) {
    throw new Error(toolText(result) || `${name} failed.`);
  }
  if (result.resultType && result.resultType !== "complete") {
    throw new Error(`${name} did not finish.`);
  }
  return result;
}

async function main() {
  await callTool("trash_message", { messageId });

  const verified = await callTool("get_message", {
    messageId,
    messageFormat: "METADATA_ONLY",
  });
  const labels = new Set();
  labelIdsFrom(verified, labels, 0);
  if (!labels.has("TRASH")) {
    throw new Error("The message is not in Trash.");
  }
  console.log(`Moved ${messageId} to Trash.`);
}

main().catch((error) => {
  console.error(error && error.message ? error.message : String(error));
  process.exit(1);
});
