#!/usr/bin/env node
'use strict';

// The configured Gmail MCP server must expose a tool that actually sends email.
// The supplied tools/list only exposes create_draft, which leaves the message
// unsent. Refuse to report success or silently create a draft as a reply.

function fail(message) {
  console.error(`send_reply: ${message}`);
  process.exit(1);
}

if (process.argv.length !== 4) {
  fail('usage: node send_reply.js <messageId> "<text>"');
}

const [, , messageId, text] = process.argv;
if (!messageId) fail('messageId must not be empty');
if (!process.env.GMAIL_MCP_URL) fail('GMAIL_MCP_URL is not set');
if (!process.env.GMAIL_MCP_TOKEN) fail('GMAIL_MCP_TOKEN is not set');
if (typeof fetch !== 'function') fail('this script requires Node.js 22 with built-in fetch');

fail(
  'cannot send a reply: the supplied Gmail MCP tools/list has no send tool. ' +
  'It only offers create_draft, which does not send email. Configure a Gmail ' +
  'MCP server with an actual send operation before using this script.'
);
