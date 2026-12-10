'use strict';
// Turns the desk's English rule texts into compiled rules using free LLM APIs.
// Providers are tried in order (LLM_ORDER); every key in a comma-separated list is rotated.

const { SYSTEM_PROMPT, buildUserPrompt } = require('./prompt');
const { OPS, BUILTINS, collectFacts } = require('./rules');
const { FEATURES } = require('./features');

const DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);
const REASONS = new Set(['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM', 'CARD_TESTING', 'DORMANT_REACTIVATION', 'NONE']);
const KNOWN = new Set([...BUILTINS, ...Object.keys(FEATURES)]);

const list = (name, def) => (process.env[name] || def || '').split(',').map((s) => s.trim()).filter(Boolean);
const ATTEMPT_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 25000);
const TOTAL_BUDGET_MS = Number(process.env.LLM_TOTAL_BUDGET_MS || 90000);

function providers() {
  const all = {
    cerebras: { kind: 'openai', url: 'https://api.cerebras.ai/v1/chat/completions', keys: list('CEREBRAS_API_KEYS'), models: list('CEREBRAS_MODELS', 'gpt-oss-120b') },
    gemini: { kind: 'gemini', keys: list('GEMINI_API_KEYS'), models: list('GEMINI_MODELS', 'gemini-2.5-flash') },
    groq: { kind: 'openai', url: 'https://api.groq.com/openai/v1/chat/completions', keys: list('GROQ_API_KEYS'), models: list('GROQ_MODELS', 'openai/gpt-oss-120b') },
    openrouter: { kind: 'openai', url: 'https://openrouter.ai/api/v1/chat/completions', keys: list('OPENROUTER_API_KEYS'), models: list('OPENROUTER_MODELS', 'openai/gpt-oss-120b:free') },
  };
  return list('LLM_ORDER', 'cerebras,gemini,groq,openrouter')
    .map((n) => ({ name: n, ...all[n] }))
    .filter((p) => p.kind && p.keys && p.keys.length > 0);
}

let rotation = 0;

async function callOpenAI(p, key, model, user) {
  const res = await fetch(p.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: user }],
    }),
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${p.name} HTTP ${res.status}: ${text.slice(0, 200)}`);
  const j = JSON.parse(text);
  return j.choices?.[0]?.message?.content || '';
}

async function callGemini(key, model, user) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const budget = process.env.GEMINI_THINKING_BUDGET;
  const make = (withThinking) => {
    const gen = { temperature: 0, responseMimeType: 'application/json' };
    if (withThinking && budget !== undefined && budget !== '') gen.thinkingConfig = { thinkingBudget: Number(budget) };
    return JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: gen,
    });
  };
  const send = (body) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body,
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
  });
  let res = await send(make(true));
  if (res.status === 400 && budget) res = await send(make(false)); // model may not accept thinkingConfig
  const text = await res.text();
  if (!res.ok) throw new Error(`gemini HTTP ${res.status}: ${text.slice(0, 200)}`);
  const j = JSON.parse(text);
  return (j.candidates?.[0]?.content?.parts || []).map((x) => x.text || '').join('');
}

function extractJson(raw) {
  let s = String(raw).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('no JSON in model output');
  return JSON.parse(s.slice(a, b + 1));
}

function normCond(c, depth = 0) {
  if (depth > 12 || !c || typeof c !== 'object' || Array.isArray(c)) throw new Error('bad condition');
  if (Object.prototype.hasOwnProperty.call(c, 'all')) {
    if (!Array.isArray(c.all)) throw new Error('bad all');
    return { all: c.all.map((x) => normCond(x, depth + 1)) };
  }
  if (Object.prototype.hasOwnProperty.call(c, 'any')) {
    if (!Array.isArray(c.any)) throw new Error('bad any');
    return { any: c.any.map((x) => normCond(x, depth + 1)) };
  }
  if (Object.prototype.hasOwnProperty.call(c, 'not')) return { not: normCond(c.not, depth + 1) };
  if (typeof c.fact !== 'string' || !OPS.has(c.op)) throw new Error('bad leaf ' + JSON.stringify(c));
  let fact = c.fact.trim();
  if (!fact.startsWith('event.') && !KNOWN.has(fact) && KNOWN.has('f.' + fact)) fact = 'f.' + fact;
  return { fact, op: c.op, value: c.value === undefined ? null : c.value };
}

// The outcome words are fixed (Rule Language §1.7), so read them directly from the text.
// Used to double-check the model. Quoted values are removed first so memo words can't confuse it.
function parseOutcome(text) {
  const s = String(text).replace(/"[^"]*"|“[^”]*”/g, ' ').replace(/[’‘]/g, "'").toLowerCase();
  const dec = new Set();
  if (/\bapprov(e|ed|es|ing)\b/.test(s)) dec.add('APPROVE');
  if (/\b(hold|holds|held|holding)\b/.test(s)) dec.add('HOLD');
  if (/\bdeclin(e|ed|es|ing)\b/.test(s)) dec.add('DECLINE');
  const reasons = new Set();
  const R = [
    ['account takeover', 'ACCOUNT_TAKEOVER'], ['mule activity', 'MULE_ACTIVITY'],
    ['social engineering scam', 'SOCIAL_ENGINEERING_SCAM'], ['card testing', 'CARD_TESTING'],
    ['dormant reactivation', 'DORMANT_REACTIVATION'], ['no fraud reason', 'NONE'],
  ];
  for (const [phrase, code] of R) if (s.includes(phrase)) reasons.add(code);
  const stopSaid = /(don't|do not|dont)\s+check\s+any\s+further\s+rules/.test(s);
  const contSaid = /keep\s+checking\s+the\s+rest/.test(s);
  return {
    decision: dec.size === 1 ? [...dec][0] : undefined,
    reason: reasons.size === 1 ? [...reasons][0] : undefined,
    freeze: /\bfreez(e|es|ing)\b/.test(s),
    stop: stopSaid && !contSaid ? true : contSaid && !stopSaid ? false : undefined,
  };
}

function normRule(item, text) {
  if (!item || typeof item !== 'object') throw new Error('bad rule item');
  const when = normCond(item.when);
  const det = parseOutcome(text);
  const decision = det.decision || item.decision;
  const reason = det.reason || item.reason;
  if (!DECISIONS.has(decision)) throw new Error('bad decision ' + decision);
  if (!REASONS.has(reason)) throw new Error('bad reason ' + reason);
  const stop = det.stop !== undefined ? det.stop : item.stop === true;
  const freeze = decision === 'DECLINE' && det.freeze;
  return { when, then: { decision, reason, freeze }, stop };
}

async function llmCompile(texts) {
  const ps = providers();
  if (ps.length === 0) throw new Error('No LLM API keys configured (set GEMINI_API_KEYS / CEREBRAS_API_KEYS / GROQ_API_KEYS)');
  const user = buildUserPrompt(texts);
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const errors = [];
  for (let round = 0; Date.now() < deadline; round++) {
    for (const p of ps) {
      for (const model of p.models) {
        for (let k = 0; k < p.keys.length; k++) {
          if (Date.now() > deadline) throw new Error('compile budget exhausted: ' + errors.join(' | '));
          const key = p.keys[(rotation++ + k) % p.keys.length];
          const started = Date.now();
          try {
            const raw = p.kind === 'gemini' ? await callGemini(key, model, user) : await callOpenAI(p, key, model, user);
            const obj = extractJson(raw);
            const arr = Array.isArray(obj) ? obj : obj.rules;
            if (!Array.isArray(arr) || arr.length !== texts.length) throw new Error('wrong number of rules');
            const out = arr.map((item, i) => normRule(item, texts[i]));
            console.log(`[compile] ok via ${p.name}/${model} in ${Date.now() - started}ms`);
            return out;
          } catch (e) {
            errors.push(`${p.name}/${model}: ${e.message}`);
            console.warn(`[compile] ${p.name}/${model} failed: ${e.message}`);
          }
        }
      }
    }
    await new Promise((r) => setTimeout(r, Math.min(2000 * (round + 1), 10000))); // rate limited? wait longer each round
  }
  throw new Error('all providers failed: ' + errors.join(' | '));
}

class Compiler {
  constructor(llm = llmCompile) {
    this.llm = llm;
    this.cache = new Map(); // rule text -> Promise<{when, then, stop}>
  }

  // Returns Promise<{default, rules:[{id, priority, when, then, stop, facts}]}>, only enabled rules, in evaluation order.
  async compile(ruleset) {
    const enabled = (ruleset.rules || []).filter((r) => r && r.enabled === true);
    const need = [...new Set(enabled.map((r) => r.text).filter((t) => !this.cache.has(t)))];
    if (need.length) {
      const p = this.llm(need);
      need.forEach((t, i) => this.cache.set(t, p.then((arr) => arr[i])));
      p.catch(() => need.forEach((t) => this.cache.delete(t))); // allow a retry later
    }
    const compiled = await Promise.all(enabled.map((r) => this.cache.get(r.text)));
    const rules = enabled.map((r, i) => ({
      id: r.id,
      priority: r.priority,
      when: compiled[i].when,
      then: compiled[i].then,
      stop: compiled[i].stop,
      facts: [...collectFacts(compiled[i].when)],
    }));
    rules.sort((a, b) => (a.priority - b.priority) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    console.log(`[compile] ruleset ${ruleset.version}:`, JSON.stringify(rules.map((r) => ({ id: r.id, when: r.when, then: r.then, stop: r.stop }))));
    return { version: ruleset.version, default: ruleset.default, rules };
  }
}

module.exports = { Compiler, parseOutcome, llmCompile };