#!/usr/bin/env node
'use strict';

const [messageId, ...textParts] = process.argv.slice(2);
const replyText = textParts.join(' ');

function fail(message) {
  console.error(`send_reply: ${message}`);
  process.exitCode = 1;
}

if (!messageId || textParts.length === 0) {
  fail('Usage: node send_reply.js <messageId> "<text>"');
} else if (!process.env.GMAIL_MCP_URL || !process.env.GMAIL_MCP_TOKEN) {
  fail('GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set.');
} else {
  // The supplied Gmail MCP tool list contains create_draft, but no tool that
  // sends a message. Creating a draft is not evidence that a reply was sent.
  fail('The configured Gmail MCP server does not expose a send tool; it only supports creating drafts, so this reply cannot be sent.');
}
