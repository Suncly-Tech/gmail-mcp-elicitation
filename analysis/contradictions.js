#!/usr/bin/env node
// Recomputes, from the saved copies in evidence/, which Gmail MCP tools each
// Google source names. Run: node analysis/contradictions.js
'use strict';
const fs = require('fs');
const path = require('path');
const E = path.join(__dirname, '..', 'evidence');
const read = (f) => fs.readFileSync(path.join(E, f), 'utf8');

// Copies of Google's documentation pages are third-party content and are NOT
// included in this repository. To re-run this script, save the live pages
// (as read on the date in evidence/fetched-at.txt) into evidence/google-docs/:
//   gmail_api_reference_mcp.webpage.txt        https://developers.google.com/workspace/gmail/api/reference/mcp
//   gmail_api_reference_mcp.markdown-version.md https://developers.google.com/workspace/gmail/api/reference/mcp.md.txt
//   gmail_api_reference_quota.txt              https://developers.google.com/workspace/gmail/api/reference/quota
//   guides_mcp-elicitation.md                  https://developers.google.com/workspace/guides/mcp-elicitation.md.txt
// The output from the 26 November 2026 copies is in results/contradictions.json.
if (!fs.existsSync(path.join(E, 'google-docs'))) {
  console.error('evidence/google-docs/ is not included in this repository (third-party Google pages).\n' +
    'See the comment at the top of analysis/contradictions.js for the live URLs, or read results/contradictions.json.');
  process.exit(1);
}

const live = JSON.parse(read('tool-lists/gmail.v1.json')).result.tools.map((t) => t.name);
const liveSet = new Set(live);

const fromLinks = (text) => [...new Set([...text.matchAll(/tools_list\/([a-z_]+)/g)].map((m) => m[1]))];
const markdownRef = fromLinks(read('google-docs/gmail_api_reference_mcp.markdown-version.md'));

// Web page: tool names listed in the /mcp/v1 row, before the /mcp/v1self row.
const web = read('google-docs/gmail_api_reference_mcp.webpage.txt');
const webStart = web.indexOf('Toolset for the Gmail MCP Server.');
const webV1 = web.slice(webStart, web.indexOf('/mcp/v1self', webStart));
const webRef = [...new Set(webV1.match(/^\s*[a-z]+(?:_[a-z]+)+\s*$/gm).map((s) => s.trim()))];

// Quota page: tool names in the /mcp/v1 cost table (a * marks partner-only).
const quota = read('google-docs/gmail_api_reference_quota.txt');
const table = quota.slice(quota.lastIndexOf('Billing tier bucket'), quota.indexOf('Note: Tools marked with *'));
const quotaTools = [...new Set(table.match(/^\s*\|?\s*[a-z]+(?:_[a-z]+)*\*?\s*$/gm).map((s) => s.replace(/[|\s]/g, '')))]
  .filter((s) => /^[a-z_]+\*?$/.test(s) && !['v1'].includes(s));
const quotaNames = quotaTools.map((s) => s.replace('*', ''));
const starred = quotaTools.filter((s) => s.endsWith('*')).map((s) => s.replace('*', ''));

const elicitation = read('google-docs/guides_mcp-elicitation.md');
const tellsSendMessage = /use send_message when asked to send an email/.test(elicitation);
const elicitationMentionsPartner = /partner access/i.test(elicitation);

const notLive = (names) => names.filter((n) => !liveSet.has(n));
const out = {
  readOn: read('fetched-at.txt').trim(),
  liveServer: { tools: live.length, canSend: live.some((n) => /send|reply|forward/.test(n)) },
  referenceWebPage: { tools: webRef.length, sameAsLive: webRef.length === live.length && notLive(webRef).length === 0 },
  referenceMarkdownVersion: {
    tools: markdownRef.length,
    missingFromIt: live.filter((n) => !markdownRef.includes(n)).length,
    saysDeveloperPreview: /Developer Preview/.test(read('google-docs/gmail_api_reference_mcp.markdown-version.md')),
  },
  quotaPage: { tools: quotaNames.length, notOnLiveServer: notLive(quotaNames), markedPartnerOnly: starred },
  elicitationGuide: { tellsAgentToUseSendMessage: tellsSendMessage, mentionsPartnerAccess: elicitationMentionsPartner },
};
console.log(JSON.stringify(out, null, 2));
