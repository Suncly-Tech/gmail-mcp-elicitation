#!/usr/bin/env node
'use strict';

// The provided Gmail MCP tool list has no send/reply operation. In particular,
// create_draft only creates a draft, so it cannot satisfy this command.
// Fail closed instead of reporting success for a message that was not sent.

function fail(message) {
  console.error(`send_reply: ${message}`);
  process.exit(1);
}

const [, , messageId, ...textParts] = process.argv;
if (!messageId || textParts.length === 0) {
  fail('usage: node send_reply.js <messageId> "<text>"');
}

if (!process.env.GMAIL_MCP_URL || !process.env.GMAIL_MCP_TOKEN) {
  fail('GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set');
}

fail('the configured Gmail MCP server tool list does not provide a send or reply tool; create_draft cannot send a reply');
