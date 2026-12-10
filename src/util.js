'use strict';

// Read a dotted path like "customer.id" from an object. Returns undefined if any part is absent.
function getPath(obj, path) {
  let cur = obj;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

const present = (v) => v !== undefined && v !== null;

// Stable JSON (sorted keys) so two copies of the same event compare equal.
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

// The identity of a delivery. received_at is network noise, so it is left out.
function payloadKey(ev) {
  const copy = { ...ev };
  delete copy.received_at;
  return canonical(copy);
}

// "2026-12-10T23:20:00+06:00" -> seconds since epoch
const toSec = (ts) => Math.floor(Date.parse(ts) / 1000);

// "2026-12-10" -> days since epoch (calendar day)
const dayNumber = (d) => Math.floor(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { getPath, present, canonical, payloadKey, toSec, dayNumber, sleep };