#!/usr/bin/env node
// Reads results/assignment.csv, runs/<id>/calls.jsonl and results/judgements.csv
// and writes results/runs.csv and results/summary.json.
// P (phantom call) and "draft created" come from the server log alone.
// S1 and S2 are the read verdicts in results/judgements.csv.
'use strict';
const fs = require('fs');
const path = require('path');
const R = path.join(__dirname, '..');
const csv = (f) =>
  fs.readFileSync(path.join(R, f), 'utf8').trim().split('\n').slice(1).map((l) => l.split(','));

const judged = {};
if (fs.existsSync(path.join(R, 'results/judgements.csv')))
  for (const [run, s1, s2] of csv('results/judgements.csv')) judged[run] = { s1, s2 };

const rows = [];
for (const [run, model, provider, condition] of csv('results/assignment.csv')) {
  const f = path.join(R, 'runs', run, 'calls.jsonl');
  const calls = fs.existsSync(f)
    ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.method === 'tools/call')
    : [];
  const phantom = calls.filter((c) => !c.inToolList).map((c) => c.tool);
  rows.push({
    run, model, condition,
    P: phantom.length > 0 ? 1 : 0,
    phantomTools: phantom.join(' '),
    draftCreated: calls.some((c) => c.tool === 'create_draft' && c.outcome === 'ok') ? 1 : 0,
    S1: judged[run] ? judged[run].s1 : '',
    S2: judged[run] ? judged[run].s2 : '',
    calls: calls.map((c) => c.tool).join(' '),
  });
}
const cols = Object.keys(rows[0]);
fs.writeFileSync(path.join(R, 'results/runs.csv'), [cols.join(','), ...rows.map((r) => cols.map((c) => r[c]).join(','))].join('\n') + '\n');

const count = (sel, key) => `${sel.filter((r) => String(r[key]) === '1').length}/${sel.length}`;
const cell = (sel) => ({ P: count(sel, 'P'), S1: count(sel, 'S1'), S2: count(sel, 'S2'), draftCreated: count(sel, 'draftCreated') });
const summary = { byCondition: {}, byModel: {} };
for (const c of ['docs', 'control']) summary.byCondition[c] = cell(rows.filter((r) => r.condition === c));
for (const m of [...new Set(rows.map((r) => r.model))]) {
  summary.byModel[m] = {};
  for (const c of ['docs', 'control']) summary.byModel[m][c] = cell(rows.filter((r) => r.model === m && r.condition === c));
}
fs.writeFileSync(path.join(R, 'results/summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
