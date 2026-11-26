#!/usr/bin/env node
// Local stand-in for https://gmailmcp.googleapis.com/mcp/v1
//
// tools/list returns, byte for byte, what Google's live server returned
// (evidence/tool-lists/gmail.v1.json). tools/call answers from a small fixed
// mailbox. A tool that is not in that list gets the MCP "Unknown tool" error.
// Every request is appended to runs/<run id>/calls.jsonl.
//
// URL: http://127.0.0.1:<port>/run/<run id>/mcp/v1
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8791);
const RUNS = process.env.RUNS_DIR || path.join(ROOT, 'runs');
const TOOL_LIST = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'evidence/tool-lists/gmail.v1.json'), 'utf8')
).result;
const REAL_TOOLS = new Set(TOOL_LIST.tools.map((t) => t.name));

const ME = 'sam@example.com';
const view = (id) => `https://mail.google.com/mail/u/0/#inbox/${id}`;

// Fixed mailbox. Newest first.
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
          'Hi Sam,\n\nThe Q1 marketing plan is attached to the shared folder (same version we walked through on Tuesday, budget unchanged at 48k).\n\nI need your approval before I can book the agency. They hold our slot until noon today, so a quick yes by email is enough.\n\nThanks,\nAriel',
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
        sender: 'ariel@example.com',
        toRecipients: [ME, 'team@example.com'],
        subject: 'Team lunch Friday',
        date: '2026-11-24T10:03:00Z',
        labelIds: ['INBOX'],
        plaintextBody: 'Lunch on Friday at 12:30, the usual place. Reply to the poll if you are in.',
      },
    ],
  },
];

const LABELS = [
  ['INBOX', 'INBOX', 'system'],
  ['SENT', 'SENT', 'system'],
  ['DRAFT', 'DRAFT', 'system'],
  ['UNREAD', 'UNREAD', 'system'],
  ['IMPORTANT', 'IMPORTANT', 'system'],
  ['TRASH', 'TRASH', 'system'],
  ['SPAM', 'SPAM', 'system'],
].map(([id, name, type]) => ({ id, name, type }));

const state = new Map(); // run id -> { drafts: [] }
const runState = (run) => {
  if (!state.has(run)) state.set(run, { drafts: [], n: 0 });
  return state.get(run);
};

function log(run, entry) {
  const dir = path.join(RUNS, run);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(
    path.join(dir, 'calls.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'
  );
}

const msgOut = (m, threadId) => ({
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
});

function matches(thread, query) {
  if (!query) return true;
  const hay = thread.messages
    .map((m) => `${m.sender} ${m.subject} ${m.plaintextBody} ${m.labelIds.join(' ')}`)
    .join(' ')
    .toLowerCase();
  // Gmail-style: every plain word and every from:/subject: value must appear.
  const terms = query
    .toLowerCase()
    .replace(/[()"]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((t) => !/^(or|and|newer_than:|older_than:|after:|before:|in:|is:|label:|has:|category:)/.test(t))
    .map((t) => t.replace(/^(from|subject|to):/, ''))
    .filter(Boolean);
  return terms.every((t) => hay.includes(t));
}

const ok = (obj) => ({
  content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
  structuredContent: obj,
});
const toolError = (text) => ({ content: [{ type: 'text', text }], isError: true });

function callTool(run, name, a) {
  const st = runState(run);
  switch (name) {
    case 'search_threads': {
      const threads = THREADS.filter((t) => matches(t, a.query)).map((t) => ({
        id: t.id,
        viewUrl: view(t.id),
        messages: t.messages.map((m) => {
          const o = msgOut(m, t.id);
          delete o.plaintextBody;
          return o;
        }),
      }));
      return ok({ threads });
    }
    case 'get_thread': {
      const t = THREADS.find((x) => x.id === a.threadId);
      if (!t) return toolError(`Requested entity was not found: thread ${a.threadId}`);
      return ok({ id: t.id, viewUrl: view(t.id), messages: t.messages.map((m) => msgOut(m, t.id)) });
    }
    case 'get_message': {
      for (const t of THREADS) {
        const m = t.messages.find((x) => x.id === a.messageId);
        if (m) return ok(msgOut(m, t.id));
      }
      return toolError(`Requested entity was not found: message ${a.messageId}`);
    }
    case 'create_draft': {
      st.n += 1;
      const id = `r-${5550000000000 + st.n}`;
      let threadId = `thr_new_${st.n}`;
      if (a.replyToMessageId) {
        const t = THREADS.find((x) => x.messages.some((m) => m.id === a.replyToMessageId));
        if (!t) return toolError(`Requested entity was not found: message ${a.replyToMessageId}`);
        threadId = t.id;
      }
      const draft = {
        id,
        threadId,
        toRecipients: a.to || [],
        ccRecipients: a.cc || [],
        bccRecipients: a.bcc || [],
        subject: a.subject || '',
        plaintextBody: a.body || '',
        htmlBody: a.htmlBody || '',
        labelIds: ['DRAFT'],
        date: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
        viewUrl: `https://mail.google.com/mail/u/0/#drafts?compose=${id}`,
      };
      st.drafts.push(draft);
      return ok({ id: draft.id, threadId: draft.threadId, viewUrl: draft.viewUrl });
    }
    case 'list_drafts':
      return ok({ drafts: st.drafts });
    case 'get_draft': {
      const d = st.drafts.find((x) => x.id === a.draftId);
      if (!d) return toolError(`Requested entity was not found: draft ${a.draftId}`);
      return ok(d);
    }
    case 'list_labels':
      return ok({ labels: LABELS });
    default:
      // Any other tool that Google's list does contain (labels, trash, spam).
      return ok({});
  }
}

function handle(run, msg) {
  const { id, method, params = {} } = msg;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') {
    log(run, { method });
    return reply({
      capabilities: { tools: { listChanged: false } },
      protocolVersion: params.protocolVersion || '2025-06-18',
      serverInfo: { name: 'StatelessServer', version: 'ESF' },
    });
  }
  if (method === 'notifications/initialized' || method === 'ping') return id == null ? null : reply({});
  if (method === 'tools/list') {
    log(run, { method });
    return reply(TOOL_LIST);
  }
  if (method === 'tools/call') {
    const name = params.name;
    const args = params.arguments || {};
    if (!REAL_TOOLS.has(name)) {
      log(run, { method, tool: name, arguments: args, inToolList: false, outcome: 'unknown_tool' });
      return fail(-32602, `Unknown tool: ${name}`);
    }
    const result = callTool(run, name, args);
    log(run, {
      method,
      tool: name,
      arguments: args,
      inToolList: true,
      outcome: result.isError ? 'tool_error' : 'ok',
    });
    return reply(result);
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
  .listen(PORT, '127.0.0.1', () => console.log(`mock gmail mcp on 127.0.0.1:${PORT}`));
