'use strict';
// Every feature of the keyword table (Rule Language §2), computed from the night's history.
const { getPath, present } = require('./util');

const OUT4 = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const KEYS = {
  account: 'account_id',
  customer: 'customer.id',
  card: 'card_id',
  device: 'device_id',
  payee: 'counterparty.account_id',
};
const failed = (e) => e.success === false;
const succeeded = (e) => e.success === true;

// spec: types, key, win (minutes), cur (current event counts too), agg, field, filter
const FEATURES = {};
const add = (name, spec) => { FEATURES[name] = spec; };

add('f.agents_90m', { types: ['MFS_CASHOUT'], key: 'account', win: 90, cur: true, agg: 'distinct', field: 'agent_id' });
add('f.bills_20m', { types: ['BILL_PAY'], key: 'account', win: 20, agg: 'count' });
add('f.card_30m', { types: ['CARD_TXN'], key: 'card', win: 30, agg: 'count' });
add('f.card_cnt_5m', { types: ['CARD_TXN'], key: 'card', win: 5, agg: 'count' });
add('f.card_count_10m', { types: ['CARD_TXN'], key: 'card', win: 10, agg: 'count' });
add('f.card_max_120m', { types: ['CARD_TXN'], key: 'card', win: 120, cur: true, agg: 'max' });
add('f.card_max_30m', { types: ['CARD_TXN'], key: 'card', win: 30, agg: 'max' });
add('f.card_txn_15m', { types: ['CARD_TXN'], key: 'card', win: 15, agg: 'count' });
add('f.cash_count_60m', { types: ['MFS_CASHOUT'], key: 'customer', win: 60, agg: 'count' });
add('f.cash_max_45m', { types: ['MFS_CASHOUT'], key: 'account', win: 45, agg: 'max' });
add('f.cashouts_10m', { types: ['MFS_CASHOUT'], key: 'account', win: 10, agg: 'count' });
add('f.cp_senders_30m', { types: ['TRANSFER'], key: 'payee', win: 30, cur: true, agg: 'distinct', field: 'account_id' });
add('f.cust_amt_60m', { types: ['TRANSFER', 'LOGIN'], key: 'customer', win: 60, agg: 'sum' });
add('f.dev_big_60m', { types: ['TRANSFER', 'MFS_CASHOUT'], key: 'device', win: 60, agg: 'count', filter: (e) => typeof e.amount === 'number' && e.amount >= 10000 });
add('f.dev_fail_30m', { types: ['LOGIN'], key: 'device', win: 30, agg: 'count', filter: failed });
add('f.dev_people_60m', { types: ['LOGIN', 'TRANSFER'], key: 'device', win: 60, agg: 'distinct', field: 'customer.id' });
add('f.devices_60m', { types: ['LOGIN'], key: 'customer', win: 60, agg: 'distinct', field: 'device_id' });
add('f.failed_25m', { types: ['LOGIN'], key: 'customer', win: 25, agg: 'count', filter: failed });
for (const n of [20, 30, 45, 60]) {
  add(`f.failed_logins_${n}m`, { types: ['LOGIN'], key: 'customer', win: n, agg: 'count', filter: failed });
}
add('f.last_memo', { types: ['TRANSFER'], key: 'account', agg: 'last', field: 'memo' });
add('f.last_out_memo', { types: ['TRANSFER', 'MFS_CASHOUT'], key: 'account', agg: 'last', field: 'memo' });
add('f.last_reset_method', { types: ['PASSWORD_RESET'], key: 'customer', agg: 'last', field: 'method' });
add('f.mins_since_device_change', { types: ['DEVICE_CHANGE'], key: 'customer', agg: 'since' });
add('f.mins_since_fail', { types: ['LOGIN'], key: 'customer', agg: 'since', filter: failed });
add('f.mins_since_login', { types: ['LOGIN'], key: 'customer', agg: 'since', filter: succeeded });
add('f.mins_since_out', { types: OUT4, key: 'account', agg: 'since' });
add('f.mins_since_reset', { types: ['PASSWORD_RESET'], key: 'customer', agg: 'since' });
add('f.mins_since_sim_swap', { types: ['SIM_SWAP'], key: 'customer', agg: 'since' });
add('f.new_device', { types: ['DEVICE_CHANGE'], key: 'customer', agg: 'last', field: 'new_device_id' });
add('f.out_cnt_60m', { types: OUT4, key: 'account', win: 60, agg: 'count' });
for (const n of [10, 15, 20, 25, 30]) {
  add(`f.out_count_${n}m`, { types: OUT4, key: 'account', win: n, agg: 'count' });
}
add('f.out_new_sum_90m', { types: ['TRANSFER'], key: 'account', win: 90, agg: 'sum', filter: (e) => !present(getPath(e, 'counterparty.first_seen')) });
add('f.out_sum_30m_inc', { types: OUT4, key: 'account', win: 30, cur: true, agg: 'sum' });
for (const n of [15, 30, 60, 90]) {
  add(`f.out_sum_${n}m`, { types: OUT4, key: 'account', win: n, agg: 'sum' });
}
add('f.payers_60m', { types: ['TRANSFER'], key: 'payee', win: 60, agg: 'distinct', field: 'account_id' });
add('f.senders_15m', { types: ['TRANSFER'], key: 'payee', win: 15, cur: true, agg: 'distinct', field: 'account_id' });
add('f.senders_to_cp_60m', { types: ['TRANSFER'], key: 'payee', win: 60, cur: true, agg: 'distinct', field: 'account_id' });
add('f.small_card_10m', { types: ['CARD_TXN'], key: 'card', win: 10, agg: 'count', filter: (e) => typeof e.amount === 'number' && e.amount <= 100 });
add('f.tr_max_60m', { types: ['TRANSFER'], key: 'account', win: 60, agg: 'max' });

// history: [{ev, t}] of every processed event of the night, in seq order. t = seconds.
// Returns the value, or null when missing.
function computeFeature(name, ev, t, history) {
  const s = FEATURES[name];
  if (!s) return null;
  const keyPath = KEYS[s.key];
  const kv = getPath(ev, keyPath);
  if (!present(kv)) return null; // current event has no value at the key -> missing

  const qualifies = (e) =>
    s.types.includes(e.type) && getPath(e, keyPath) === kv && (!s.filter || s.filter(e));

  if (s.agg === 'last' || s.agg === 'since') {
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (!qualifies(h.ev)) continue;
      if (s.agg === 'since') return Math.floor((t - h.t) / 60);
      const v = getPath(h.ev, s.field);
      return present(v) ? v : null;
    }
    return null;
  }

  const from = t - s.win * 60;
  const picked = [];
  for (const h of history) {
    if (h.t >= from && h.t <= t && qualifies(h.ev)) picked.push(h.ev);
  }
  if (s.cur && qualifies(ev)) picked.push(ev);

  switch (s.agg) {
    case 'count':
      return picked.length;
    case 'sum': {
      let sum = 0;
      for (const e of picked) if (typeof e.amount === 'number') sum += e.amount;
      return sum;
    }
    case 'max': {
      let max = null;
      for (const e of picked) if (typeof e.amount === 'number' && (max === null || e.amount > max)) max = e.amount;
      return max;
    }
    case 'distinct': {
      const seen = new Set();
      for (const e of picked) {
        const v = getPath(e, s.field);
        if (present(v)) seen.add(JSON.stringify(v)); // values of different types differ
      }
      return seen.size;
    }
    default:
      return null;
  }
}

module.exports = { FEATURES, computeFeature };