'use strict';
// Replays a practice night against a running server and compares every answer.
// Usage: node test/replay.js test/Night_Watch_Night_0.json http://localhost:3000

const fs = require('fs');

const file = process.argv[2] || 'test/Night_Watch_Night_0.json';
const base = (process.argv[3] || 'http://localhost:3000').replace(/\/$/, '');
const night = JSON.parse(fs.readFileSync(file, 'utf8'));
const suffix = '-' + Date.now(); // fresh session every run

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;

async function post(ev) {
  const e = { ...ev, session_id: ev.session_id + suffix };
  const r = await fetch(base + '/decide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(e),
  });
  let body;
  try { body = await r.json(); } catch { body = null; }
  return { status: r.status, body };
}

function check(d, got) {
  const problems = [];
  if (got.status !== d.status) problems.push(`status ${got.status} != ${d.status}`);
  const exp = d.body || {};
  const b = got.body || {};
  for (const f of ['error', 'decision', 'reason_codes', 'matched_rules', 'actions', 'balance_after']) {
    if (exp[f] === undefined || exp[f] === null) continue;
    if (JSON.stringify(b[f]) !== JSON.stringify(exp[f])) problems.push(`${f}: got ${JSON.stringify(b[f])} expected ${JSON.stringify(exp[f])}`);
  }
  for (const [k, v] of Object.entries(exp.facts || {})) {
    const g = b.facts ? b.facts[k] : undefined;
    if (JSON.stringify(g === undefined ? null : g) !== JSON.stringify(v)) problems.push(`facts.${k}: got ${JSON.stringify(g)} expected ${JSON.stringify(v)}`);
  }
  const label = `seq ${d.event.seq} ${d.event.type}`;
  if (problems.length) {
    fail++;
    console.log(`FAIL ${label}\n   ${problems.join('\n   ')}`);
  } else {
    pass++;
    console.log(`ok   ${label} -> ${b.decision || b.error}`);
  }
}

(async () => {
  const ds = night.deliveries;
  let i = 0;
  while (i < ds.length) {
    const d = ds[i];
    if (d.wave === 'seq') {
      check(d, await post(d.event));
      i++;
      continue;
    }
    // a non-sequential wave: send the whole block at once, in the wave's order, ~50 ms apart
    const group = [];
    while (i < ds.length && ds[i].wave === d.wave && ds[i].block === d.block) group.push(ds[i++]);
    const wave = (night.waves || []).filter((w) => w.kind === d.wave)[d.block || 0];
    if (wave && Array.isArray(wave.order)) {
      group.sort((a, b) => wave.order.indexOf(a.event.seq) - wave.order.indexOf(b.event.seq));
    }
    const results = await Promise.all(group.map(async (g, k) => {
      await sleep(k * 50);
      return post(g.event);
    }));
    group.forEach((g, k) => check(g, results[k]));
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();