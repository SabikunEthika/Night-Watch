'use strict';
// Evaluating compiled conditions exactly as Rule Language §1.3-1.4 says.

const BUILTINS = new Set([
  'account.balance',
  'txn.hour',
  'txn.geo_is_home',
  'txn.amount_pct_of_monthly_avg',
  'counterparty.is_new',
  'counterparty.first_seen_days',
  'counterparty.confirmed_fraud',
  'counterparty.mins_since_beneficiary_add',
]);

const OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing']);

// JSON scalar type of a value, or null for objects/arrays (never accepted by comparisons)
function scalarType(v) {
  if (v === null || v === undefined) return null;
  const t = typeof v;
  return t === 'string' || t === 'number' || t === 'boolean' ? t : null;
}
const sameScalar = (a, b) => scalarType(a) !== null && scalarType(a) === scalarType(b) && a === b;
const norm = (s) => s.normalize('NFC').toLowerCase();

// val(name) returns the fact value, null/undefined when missing
function evalCond(c, val) {
  if (!c || typeof c !== 'object') return false;
  if (Array.isArray(c.all)) return c.all.every((x) => evalCond(x, val));
  if (Array.isArray(c.any)) return c.any.some((x) => evalCond(x, val));
  if (Object.prototype.hasOwnProperty.call(c, 'not')) return !evalCond(c.not, val);

  const v = val(c.fact);
  const missing = v === null || v === undefined;
  if (c.op === 'is_missing') return missing;
  if (missing) return false;
  const x = c.value;

  switch (c.op) {
    case 'eq':
      return sameScalar(v, x);
    case 'neq':
      return scalarType(v) !== null && scalarType(v) === scalarType(x) && v !== x;
    case 'gt':
      return typeof v === 'number' && typeof x === 'number' && v > x;
    case 'gte':
      return typeof v === 'number' && typeof x === 'number' && v >= x;
    case 'lt':
      return typeof v === 'number' && typeof x === 'number' && v < x;
    case 'lte':
      return typeof v === 'number' && typeof x === 'number' && v <= x;
    case 'in':
      return Array.isArray(x) && x.some((e) => sameScalar(v, e));
    case 'not_in':
      return Array.isArray(x) && scalarType(v) !== null && !x.some((e) => sameScalar(v, e));
    case 'contains_any': {
      if (typeof v !== 'string' || !Array.isArray(x)) return false;
      const s = norm(v);
      return x.some((e) => typeof e === 'string' && s.includes(norm(e)));
    }
    default:
      return false;
  }
}

// Every fact name a condition reads
function collectFacts(c, out = new Set()) {
  if (!c || typeof c !== 'object') return out;
  if (Array.isArray(c.all)) c.all.forEach((x) => collectFacts(x, out));
  else if (Array.isArray(c.any)) c.any.forEach((x) => collectFacts(x, out));
  else if (Object.prototype.hasOwnProperty.call(c, 'not')) collectFacts(c.not, out);
  else if (typeof c.fact === 'string') out.add(c.fact);
  return out;
}

module.exports = { evalCond, collectFacts, BUILTINS, OPS };