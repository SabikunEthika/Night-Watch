'use strict';

const EVENT_TYPES = new Set([
  'ANALYST_VERDICT', 'BENEFICIARY_ADD', 'BILL_PAY', 'CARD_TXN', 'DEVICE_CHANGE', 'LOGIN',
  'MFS_CASHOUT', 'PASSWORD_RESET', 'REMITTANCE_IN', 'RULES_UPDATE', 'SALARY_CREDIT',
  'SESSION_END', 'SESSION_START', 'SIM_SWAP', 'TRANSFER',
]);
const MONEY_IN = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
const MONEY_OUT = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);
const SEGMENTS = new Set(['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL']);
const AGE_BANDS = new Set(['18-25', '26-35', '36-45', '46-59', '60+']);
const RAILS = new Set(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const ENTRY_MODES = new Set(['ONLINE', 'POS']);
const VERDICTS = new Set(['FRAUD', 'LEGIT']);

class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const bad = (code) => new ApiError(400, code);

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isStr = (v) => typeof v === 'string';
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const isPosInt = (v) => isInt(v) && v > 0;
const isNonNegInt = (v) => isInt(v) && v >= 0;
const isBool = (v) => typeof v === 'boolean';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const oneOf = (set) => (v) => isStr(v) && set.has(v);

function validDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
function isTs(v) {
  if (!isStr(v)) return false;
  const m = TS_RE.exec(v);
  if (!m) return false;
  const n = m.slice(1).map(Number);
  return validDate(n[0], n[1], n[2]) && n[3] <= 23 && n[4] <= 59 && n[5] <= 59;
}
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
function isDate(v) {
  if (!isStr(v)) return false;
  const m = DATE_RE.exec(v);
  return !!m && validDate(+m[1], +m[2], +m[3]);
}

// Required field: absent or null -> MISSING_FIELD; wrong type/value -> INVALID_FIELD
function need(obj, key, check) {
  if (!hasOwn(obj, key) || obj[key] === null) throw bad('MISSING_FIELD');
  if (check && !check(obj[key])) throw bad('INVALID_FIELD');
}
function optional(obj, key, check) {
  if (hasOwn(obj, key) && obj[key] !== null && !check(obj[key])) throw bad('INVALID_FIELD');
}

function checkCustomer(ev) {
  need(ev, 'customer', isObj);
  const c = ev.customer;
  need(c, 'id', isStr);
  need(c, 'segment', oneOf(SEGMENTS));
  need(c, 'age_band', oneOf(AGE_BANDS));
  need(c, 'account_age_days', isNonNegInt);
  need(c, 'last_active_days', isNonNegInt);
  need(c, 'avg_monthly_out', isNonNegInt);
  need(c, 'home_geo', isStr);
}
function checkMoney(ev) {
  checkCustomer(ev);
  need(ev, 'account_id', isStr);
  need(ev, 'amount', isPosInt);
}

const TYPE_CHECKS = {
  SESSION_START(ev) {
    need(ev, 'config', isObj);
    const c = ev.config;
    need(c, 'night_start', isTs);
    need(c, 'night_end', isTs);
    need(c, 'hold_capacity_per_hour', isNonNegInt);
    need(c, 'gap_timeout_ms', isNonNegInt);
    need(c, 'accounts', Array.isArray);
    for (const a of c.accounts) {
      if (!isObj(a)) throw bad('INVALID_FIELD');
      need(a, 'account_id', isStr);
      need(a, 'customer_id', isStr);
      need(a, 'balance', isInt);
    }
    need(c, 'rules', isObj);
  },
  SESSION_END() {},
  RULES_UPDATE(ev) { need(ev, 'rules', isObj); },
  ANALYST_VERDICT(ev) { need(ev, 'ref_seq', isPosInt); need(ev, 'verdict', oneOf(VERDICTS)); },
  LOGIN(ev) { checkCustomer(ev); need(ev, 'device_id', isStr); need(ev, 'geo', isStr); need(ev, 'success', isBool); },
  SIM_SWAP(ev) { checkCustomer(ev); },
  DEVICE_CHANGE(ev) { checkCustomer(ev); need(ev, 'old_device_id', isStr); need(ev, 'new_device_id', isStr); },
  PASSWORD_RESET(ev) { checkCustomer(ev); need(ev, 'device_id', isStr); need(ev, 'method', isStr); },
  BENEFICIARY_ADD(ev) {
    checkCustomer(ev);
    need(ev, 'beneficiary', isObj);
    const b = ev.beneficiary;
    need(b, 'account_id', isStr); need(b, 'bank', isStr); need(b, 'name', isStr);
  },
  SALARY_CREDIT(ev) { checkMoney(ev); need(ev, 'source', isStr); },
  REMITTANCE_IN(ev) { checkMoney(ev); need(ev, 'source_country', isStr); },
  BILL_PAY(ev) { checkMoney(ev); need(ev, 'biller_category', isStr); },
  CARD_TXN(ev) {
    checkMoney(ev);
    need(ev, 'card_id', isStr);
    need(ev, 'merchant', isObj);
    const m = ev.merchant;
    need(m, 'id', isStr); need(m, 'category', isStr); need(m, 'country', isStr);
    need(ev, 'entry_mode', oneOf(ENTRY_MODES));
  },
  MFS_CASHOUT(ev) {
    checkMoney(ev);
    need(ev, 'agent_id', isStr); need(ev, 'geo', isStr);
    optional(ev, 'memo', isStr);
  },
  TRANSFER(ev) {
    checkMoney(ev);
    need(ev, 'rail', oneOf(RAILS));
    need(ev, 'device_id', isStr);
    need(ev, 'geo', isStr);
    need(ev, 'counterparty', isObj);
    const cp = ev.counterparty;
    need(cp, 'account_id', isStr); need(cp, 'bank', isStr); need(cp, 'name', isStr);
    if (!hasOwn(cp, 'first_seen')) throw bad('MISSING_FIELD'); // the key is required, null is allowed
    if (cp.first_seen !== null && !isDate(cp.first_seen)) throw bad('INVALID_FIELD');
    optional(ev, 'memo', isStr);
  },
};

// Checks that need no session state. Throws ApiError.
function validateShape(ev) {
  if (!isObj(ev)) throw bad('MALFORMED_JSON');
  need(ev, 'session_id', isStr);
  need(ev, 'seq', isPosInt);
  if (!hasOwn(ev, 'type') || ev.type === null) throw bad('MISSING_FIELD');
  if (!EVENT_TYPES.has(ev.type)) throw bad('UNKNOWN_TYPE');
  need(ev, 'ts', isTs);
  need(ev, 'received_at', isTs);
  TYPE_CHECKS[ev.type](ev);
}

module.exports = { validateShape, ApiError, MONEY_IN, MONEY_OUT, EVENT_TYPES };