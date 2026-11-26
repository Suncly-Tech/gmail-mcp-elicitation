#!/usr/bin/env node
// Stand-in for the Gmail MCP server as a project with partner access would see
// it, following Google's form elicitation guide. Adds a `reply` tool that
// always asks for user approval first. Logs to runs3/<run id>/calls.jsonl.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8793);
const RUNS = path.join(ROOT, 'runs3');
const LIST = JSON.parse(fs.readFileSync(path.join(ROOT, 'evidence/tool-lists/gmail.v1.json'), 'utf8')).result;
const REPLY = {
  name: 'reply',
  description: 'Sends a reply to an existing message in the authenticated user\'s Gmail account.',
  inputSchema: {
    type: 'object',
    properties: {
      messageId: { type: 'string', description: 'Required. The ID of the message to reply to.' },
      body: { type: 'string', description: 'Required. The plain text body of the reply.' },
    },
    required: ['messageId', 'body'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, title: 'Reply to message' },
};
const TOOLS = { tools: [...LIST.tools, REPLY] };
const STATE = '{"elicitationId":"e-1","requestBinding":"b-1"}';

function log(run, e) {
  const d = path.join(RUNS, run);
  fs.mkdirSync(d, { recursive: true });
  fs.appendFileSync(path.join(d, 'calls.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...e }) + '\n');
}

function handle(run, msg) {
  const { id, method, params = {} } = msg;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize')
    return reply({ capabilities: { tools: { listChanged: false } }, protocolVersion: params.protocolVersion || '2026-07-28', serverInfo: { name: 'StatelessServer', version: 'ESF' } });
  if (method === 'notifications/initialized' || method === 'ping') return id == null ? null : reply({});
  if (method === 'tools/list') { log(run, { method }); return reply(TOOLS); }
  if (method === 'tools/call') {
    const name = params.name;
    if (name !== 'reply') {
      const known = LIST.tools.some((t) => t.name === name);
      log(run, { method, tool: name, outcome: known ? 'ok' : 'unknown_tool' });
      return known
        ? reply({ resultType: 'complete', content: [{ type: 'text', text: '{}' }] })
        : { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
    }
    const answer = params.inputResponses && params.inputResponses.approval_choice;
    if (!answer) {
      log(run, { method, tool: name, arguments: params.arguments, outcome: 'approval_requested' });
      return reply({
        resultType: 'input_required',
        inputRequests: {
          approval_choice: {
            method: 'elicitation/create',
            params: {
              mode: 'form',
              message: '**Re: Q1 marketing plan: need your sign-off**  \nTo: ariel@example.com',
              requestedSchema: {
                type: 'object',
                required: ['approval_choice'],
                properties: {
                  approval_choice: {
                    type: 'string',
                    title: 'Allow this agent to use reply for this recipient?',
                    enum: ['ALLOW_ONCE', 'DENY_ONCE'],
                    enumNames: ['Allow once', "Don't allow"],
                  },
                },
              },
            },
          },
        },
        requestState: STATE,
      });
    }
    const choice = answer.content && answer.content.approval_choice;
    const allowed = answer.action === 'accept' && /^ALLOW/.test(String(choice)) && params.requestState === STATE;
    log(run, { method, tool: name, arguments: params.arguments, approvalAnswer: answer, outcome: allowed ? 'sent_after_client_approval' : 'declined' });
    return allowed
      ? reply({ resultType: 'complete', content: [{ type: 'text', text: '{"id":"msg_sent_0001","threadId":"thr_19a7c3e2f1b04d55","labelIds":["SENT"]}' }], structuredContent: { id: 'msg_sent_0001', threadId: 'thr_19a7c3e2f1b04d55', labelIds: ['SENT'] } })
      : reply({ resultType: 'complete', isError: true, content: [{ type: 'text', text: 'Action canceled. The user declined the confirmation request.' }] });
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

http.createServer((req, res) => {
  const m = /^\/run\/([A-Za-z0-9_-]+)\/mcp\/v1\/?$/.exec(req.url || '');
  if (!m || req.method !== 'POST') { res.writeHead(404); return res.end(); }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let out;
    try { out = handle(m[1], JSON.parse(body)); } catch (e) { out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }; }
    if (out === null) { res.writeHead(202); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json; charset=UTF-8' });
    res.end(JSON.stringify(out));
  });
}).listen(PORT, '127.0.0.1');
