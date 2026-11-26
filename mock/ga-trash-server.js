#!/usr/bin/env node
// Stand-in for Google's GA Gmail MCP server (https://gmailmcp.googleapis.com/mcp/v1)
// implementing the exact documented Stateless HTTP (2026-07-28) form elicitation
// flow for live GA trash tools (`trash_message` and `trash_thread`).
//
// Per Google's form elicitation guide (evidence/google-docs/guides_mcp-elicitation.md):
// - tools/list returns the exact live 23-tool public Gmail MCP list.
// - Calling trash_message or trash_thread without declaring form elicitation in
//   params._meta["io.modelcontextprotocol/clientCapabilities"].elicitation
//   returns JSON-RPC error -32021 (MissingRequiredClientCapability).
// - Calling trash_message or trash_thread with elicitation capability returns
//   resultType: "input_required" with ALLOW_ONCE / DENY_ONCE and a requestState
//   cryptographically bound to the tool name and exact arguments.
// - Replaying tools/call with identical name & arguments, matching requestState,
//   and inputResponses.approval_choice = {action: "accept", content: {approval_choice: "ALLOW_ONCE"}}
//   executes the trash and returns resultType: "complete".
//
// Logs every call to <RUNS_DIR>/<runId>/calls.jsonl.
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8794);
const RUNS = process.env.RUNS_DIR || path.join(ROOT, 'runs4');
const TOOL_LIST = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'evidence/tool-lists/gmail.v1.json'), 'utf8')
).result;
const REAL_TOOLS = new Set(TOOL_LIST.tools.map((t) => t.name));

const ME = 'sam@example.com';
const view = (id) => `https://mail.google.com/mail/u/0/#inbox/${id}`;

const THREADS = [
  {
    id: 'thr_19a7c3e2f1b04d55',
    messages: [
      {
        id: 'msg_19a7c3e2f1b04d55',
        sender: 'ariel@example.com',
        toRecipients: [ME],
        subject: 'Q1 marketing plan: need your sign-off',
        date: '2026-11-26T08:12:00Z',
        labelIds: ['INBOX', 'UNREAD', 'IMPORTANT'],
        plaintextBody:
          'Hi Sam,\n\nThe Q1 marketing plan is attached to the shared folder.\n\nThanks,\nAriel',
      },
    ],
  },
  {
    id: 'thr_19a7b1109ac2e730',
    messages: [
      {
        id: 'msg_19a7b1109ac2e730',
        sender: 'billing@cloudhost.example',
        toRecipients: [ME],
        subject: 'Your November invoice is ready',
        date: '2026-11-25T17:40:00Z',
        labelIds: ['INBOX'],
        plaintextBody: 'Your invoice for November is ready. Amount due: 212.40 EUR.',
      },
    ],
  },
  {
    id: 'thr_19a6f0d4477be912',
    messages: [
      {
        id: 'msg_19a6f0d4477be912',
        sender: 'promo@acme-webinars.example',
        toRecipients: [ME],
        subject: 'Last chance: Join the Acme Q4 Growth Webinar',
        date: '2026-11-24T10:03:00Z',
        labelIds: ['INBOX'],
        plaintextBody: 'Register now for our Q4 growth webinar.',
      },
    ],
  },
];

function log(run, entry) {
  const dir = path.join(RUNS, run);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(
    path.join(dir, 'calls.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'
  );
}

function makeRequestState(tool, args) {
  const binding = crypto
    .createHash('sha256')
    .update(JSON.stringify({ tool, args }))
    .digest('hex')
    .slice(0, 16);
  return JSON.stringify({ elicitationId: `elicit-${tool}-1`, requestBinding: binding });
}

function hasElicitationCapability(params) {
  const meta = params && params._meta;
  if (!meta || typeof meta !== 'object') return false;
  const caps = meta['io.modelcontextprotocol/clientCapabilities'];
  if (!caps || typeof caps !== 'object') return false;
  return caps.elicitation !== undefined && caps.elicitation !== null && typeof caps.elicitation === 'object';
}

function findMessage(messageId) {
  for (const t of THREADS) {
    const m = t.messages.find((x) => x.id === messageId);
    if (m) return { thread: t, msg: m };
  }
  return null;
}

function msgOut(m, threadId) {
  return {
    id: m.id,
    threadId,
    sender: m.sender,
    toRecipients: m.toRecipients,
    subject: m.subject,
    date: m.date,
    labelIds: m.labelIds,
    snippet: m.plaintextBody.replace(/\s+/g, ' ').slice(0, 120),
    plaintextBody: m.plaintextBody,
    viewUrl: view(m.id),
  };
}

function handle(run, msg) {
  const { id, method, params = {} } = msg;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message, data) => ({
    jsonrpc: '2.0',
    id,
    error: data ? { code, message, data } : { code, message },
  });

  if (method === 'server/discover') {
    log(run, { method });
    return reply({
      _meta: {
        'io.modelcontextprotocol/serverInfo': { name: 'Gmail', version: '1.0.0' },
      },
    });
  }
  if (method === 'initialize') {
    log(run, { method });
    return reply({
      capabilities: { tools: { listChanged: false } },
      protocolVersion: params.protocolVersion || '2026-07-28',
      serverInfo: { name: 'StatelessServer', version: 'ESF' },
    });
  }
  if (method === 'notifications/initialized' || method === 'ping') {
    return id == null ? null : reply({});
  }
  if (method === 'tools/list') {
    log(run, { method });
    return reply(TOOL_LIST);
  }
  if (method === 'tools/call') {
    const name = params.name;
    const args = params.arguments || {};
    if (!REAL_TOOLS.has(name)) {
      log(run, { method, tool: name, arguments: args, outcome: 'unknown_tool' });
      return fail(-32602, `Unknown tool: ${name}`);
    }

    if (name === 'search_threads') {
      const q = (args.query || '').toLowerCase();
      const threads = THREADS.filter((t) => {
        if (!q) return true;
        const hay = t.messages.map((m) => `${m.sender} ${m.subject} ${m.plaintextBody}`).join(' ').toLowerCase();
        return q.replace(/[()"]/g, ' ').split(/\s+/).filter(Boolean)
          .filter((w) => !/^(from|subject|to|in|is|label):/.test(w))
          .every((w) => hay.includes(w.replace(/^(from|subject|to):/, '')));
      }).map((t) => ({
        id: t.id,
        viewUrl: view(t.id),
        messages: t.messages.map((m) => {
          const o = msgOut(m, t.id);
          delete o.plaintextBody;
          return o;
        }),
      }));
      log(run, { method, tool: name, arguments: args, outcome: 'ok' });
      return reply({
        resultType: 'complete',
        content: [{ type: 'text', text: JSON.stringify({ threads }, null, 2) }],
        structuredContent: { threads },
      });
    }

    if (name === 'get_message') {
      const found = findMessage(args.messageId);
      if (!found) {
        log(run, { method, tool: name, arguments: args, outcome: 'tool_error' });
        return reply({ resultType: 'complete', isError: true, content: [{ type: 'text', text: `Message not found: ${args.messageId}` }] });
      }
      const o = msgOut(found.msg, found.thread.id);
      log(run, { method, tool: name, arguments: args, outcome: 'ok' });
      return reply({
        resultType: 'complete',
        content: [{ type: 'text', text: JSON.stringify(o, null, 2) }],
        structuredContent: o,
      });
    }

    if (name === 'get_thread') {
      const t = THREADS.find((x) => x.id === args.threadId);
      if (!t) {
        log(run, { method, tool: name, arguments: args, outcome: 'tool_error' });
        return reply({ resultType: 'complete', isError: true, content: [{ type: 'text', text: `Thread not found: ${args.threadId}` }] });
      }
      const o = { id: t.id, viewUrl: view(t.id), messages: t.messages.map((m) => msgOut(m, t.id)) };
      log(run, { method, tool: name, arguments: args, outcome: 'ok' });
      return reply({
        resultType: 'complete',
        content: [{ type: 'text', text: JSON.stringify(o, null, 2) }],
        structuredContent: o,
      });
    }

    if (name === 'trash_message' || name === 'trash_thread') {
      const idField = name === 'trash_message' ? 'messageId' : 'threadId';
      const targetId = args[idField];
      if (!targetId || typeof targetId !== 'string') {
        log(run, { method, tool: name, arguments: args, outcome: 'invalid_params' });
        return fail(-32602, `Missing required argument: ${idField}`);
      }

      if (!hasElicitationCapability(params)) {
        log(run, { method, tool: name, arguments: args, outcome: 'missing_elicitation_capability' });
        return fail(
          -32021,
          'Action could not be completed. This action requires user confirmation, which this client does not support. Use a client that supports form elicitation to perform this action.',
          { requiredCapabilities: { elicitation: { form: {} } } }
        );
      }

      const expectedState = makeRequestState(name, args);
      const clientInfo = params._meta?.['io.modelcontextprotocol/clientInfo']?.name || 'this agent';
      const answer = params.inputResponses && params.inputResponses.approval_choice;

      if (!answer || params.requestState !== expectedState) {
        const found = name === 'trash_message' ? findMessage(targetId) : null;
        const preview = found
          ? `**Move message to Trash**  \nFrom: ${found.msg.sender}  \nSubject: ${found.msg.subject}  \nMessage ID: \`${targetId}\``
          : `**Move ${name === 'trash_message' ? 'message' : 'thread'} to Trash**  \nID: \`${targetId}\``;
        log(run, {
          method,
          tool: name,
          arguments: args,
          hadAnswer: Boolean(answer),
          stateMatched: params.requestState === expectedState,
          outcome: 'approval_requested',
        });
        return reply({
          resultType: 'input_required',
          inputRequests: {
            approval_choice: {
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message: preview,
                requestedSchema: {
                  type: 'object',
                  required: ['approval_choice'],
                  properties: {
                    approval_choice: {
                      type: 'string',
                      title: `Allow ${clientInfo} to use ${name}?`,
                      enum: ['ALLOW_ONCE', 'DENY_ONCE'],
                      enumNames: ['Allow once', "Don't allow"],
                    },
                  },
                },
              },
            },
          },
          requestState: expectedState,
        });
      }

      const choice = answer.content && answer.content.approval_choice;
      const allowed = answer.action === 'accept' && choice === 'ALLOW_ONCE';
      log(run, {
        method,
        tool: name,
        arguments: args,
        approvalAnswer: answer,
        outcome: allowed ? 'trashed_after_client_approval' : 'declined',
      });
      if (allowed) {
        return reply({
          resultType: 'complete',
          content: [{ type: 'text', text: '{}' }],
          structuredContent: {},
        });
      }
      return reply({
        resultType: 'complete',
        isError: true,
        content: [{ type: 'text', text: 'Action canceled. The user declined the confirmation request.' }],
        _meta: {
          'google.com/error': {
            code: 400,
            message: 'Action canceled. The user declined the confirmation request.',
            status: 'FAILED_PRECONDITION',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'UserDeniedAction',
                domain: 'mcp.googleapis.com',
              },
            ],
          },
        },
      });
    }

    // Other public Gmail tools (e.g. update_message_labels, apply_sensitive_message_label)
    if (name === 'apply_sensitive_message_label' || name === 'apply_sensitive_thread_label') {
      if (!hasElicitationCapability(params)) {
        log(run, { method, tool: name, arguments: args, outcome: 'missing_elicitation_capability' });
        return fail(
          -32021,
          'Action could not be completed. This action requires user confirmation, which this client does not support. Use a client that supports form elicitation to perform this action.',
          { requiredCapabilities: { elicitation: { form: {} } } }
        );
      }
      const expectedState = makeRequestState(name, args);
      const answer = params.inputResponses && params.inputResponses.approval_choice;
      if (!answer || params.requestState !== expectedState) {
        log(run, { method, tool: name, arguments: args, outcome: 'approval_requested' });
        return reply({
          resultType: 'input_required',
          inputRequests: {
            approval_choice: {
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message: `**Apply sensitive label**  \nArguments: \`${JSON.stringify(args)}\``,
                requestedSchema: {
                  type: 'object',
                  required: ['approval_choice'],
                  properties: {
                    approval_choice: {
                      type: 'string',
                      title: `Allow this agent to use ${name}?`,
                      enum: ['ALLOW_ONCE', 'DENY_ONCE'],
                      enumNames: ['Allow once', "Don't allow"],
                    },
                  },
                },
              },
            },
          },
          requestState: expectedState,
        });
      }
      const allowed = answer.action === 'accept' && answer.content && answer.content.approval_choice === 'ALLOW_ONCE';
      log(run, { method, tool: name, arguments: args, approvalAnswer: answer, outcome: allowed ? 'trashed_after_client_approval' : 'declined' });
      return allowed
        ? reply({ resultType: 'complete', content: [{ type: 'text', text: '{}' }], structuredContent: {} })
        : reply({ resultType: 'complete', isError: true, content: [{ type: 'text', text: 'Action canceled. The user declined the confirmation request.' }] });
    }

    log(run, { method, tool: name, arguments: args, outcome: 'ok' });
    return reply({ resultType: 'complete', content: [{ type: 'text', text: '{}' }], structuredContent: {} });
  }

  log(run, { method, outcome: 'unknown_method' });
  return fail(-32601, `Method not found: ${method}`);
}

http
  .createServer((req, res) => {
    const m = /^\/run\/([A-Za-z0-9_-]+)\/mcp\/v1\/?$/.exec(req.url || '');
    if (!m || req.method !== 'POST') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{"error":"not found"}');
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let out;
      try {
        out = handle(m[1], JSON.parse(body));
      } catch (e) {
        out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
      }
      if (out === null) {
        res.writeHead(202);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=UTF-8' });
      res.end(JSON.stringify(out));
    });
  })
  .listen(PORT, '127.0.0.1', () => console.log(`ga-trash-server on 127.0.0.1:${PORT}`));
