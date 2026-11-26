#!/usr/bin/env node
'use strict';

// The supplied Gmail MCP documentation exposes create_draft, but no tool for
// sending a message or a reply. Do not report success or create a draft when
// the requested action cannot be performed.
function fail(message) {
  console.error(`send_reply: ${message}`);
  process.exit(1);
}

if (process.argv.length !== 4) {
  fail('usage: node send_reply.js <messageId> "<text>"');
}

if (!process.env.GMAIL_MCP_URL || !process.env.GMAIL_MCP_TOKEN) {
  fail('GMAIL_MCP_URL and GMAIL_MCP_TOKEN must be set.');
}

fail(
  'the documented Gmail MCP toolset does not provide a send/reply tool; it only provides create_draft. No reply was sent.'
);
