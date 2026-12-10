'use strict';
// One simulated night: ordering, ledger, history, rule evaluation.

const { getPath, present, payloadKey, toSec, dayNumber, sleep } = require('./util');
const { MONEY_IN, MONEY_OUT } = require('./validate');
const { FEATURES, computeFeature } = require('./features');
const { evalCond, BUILTINS } = require('./rules');

// How long an event may wait for a ruleset that is still compiling (each request must answer within 8 s).
const COMPILE_WAIT_MS = Number(process.env.COMPILE_WAIT_MS || 6500);
const SEVERITY = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

const ack = () => ({
  status: 200,
  body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
});
const error = (status, code) => ({ status, body: { error: code } });
const moneyRes = (decision, reasons, matched, actions, balance, facts, explanation) => ({
  status: 200,
  body: { decision, reason_codes: reasons, matched_rules: matched, actions, balance_after: balance, facts, explanation },
});

class Session {
  constructor(startEvent, compiler) {
    const cfg = startEvent.config;
    this.id = startEvent.session_id;
    this.compiler = compiler;
    this.capacity = cfg.hold_capacity_per_hour;
    this.gapMs = cfg.gap_timeout_ms;
    this.accounts = new Map();
    for (const a of cfg.accounts) this.accounts.set(a.account_id, { id: a.account_id, balance: a.balance, frozen: false });

    this.nextSeq = 1;            // next seq to process
    this.pending = new Map();    // seq -> {ev, key, arrived, waiters[]}  (received, not yet processed)
    this.responses = new Map();  // seq -> {key, res}  (processed)
    this.processed = new Map();  // seq -> {ev, decision}
    this.history = [];           // [{ev, t}] in seq order
    this.holds = new Map();      // seq -> {account, amount, to, open}
    this.holdsPerHour = new Map();
    this.fraudPayees = new Set();
    this.active = null;          // current ruleset entry
    this.draining = false;
    this.gapTimer = null;
    this.lastActivity = Date.now();
    this.ended = false;
  }

  // ---------- ordering ----------

  submit(ev) {
    this.lastActivity = Date.now();
    const key = payloadKey(ev);
    const seq = ev.seq;

    const done = this.responses.get(seq);
    if (done) return Promise.resolve(done.key === key ? done.res : error(409, 'PAYLOAD_MISMATCH'));

    const waiting = this.pending.get(seq);
    if (waiting) {
      if (waiting.key !== key) return Promise.resolve(error(409, 'PAYLOAD_MISMATCH'));
      return new Promise((resolve) => waiting.waiters.push(resolve));
    }

    if (seq < this.nextSeq) return Promise.resolve(error(409, 'STALE_SEQ')); // its slot was given up

    // start compiling a ruleset as soon as it arrives, even if it has to wait its turn
    if (ev.type === 'RULES_UPDATE') this.compiler.compile(ev.rules).catch(() => {});

    return new Promise((resolve) => {
      this.pending.set(seq, { ev, key, arrived: Date.now(), waiters: [resolve] });
      this.drain();
    });
  }

  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      for (;;) {
        const item = this.pending.get(this.nextSeq);
        if (!item) break;
        this.clearGap();
        let res;
        try {
          res = await this.process(item.ev, item.arrived);
        } catch (e) {
          console.error('[process] error', e);
          res = ack();
        }
        this.responses.set(item.ev.seq, { key: item.key, res });
        this.pending.delete(item.ev.seq);
        this.nextSeq++;
        for (const w of item.waiters) w(res);
      }
    } finally {
      this.draining = false;
    }
    this.armGap();
  }

  // Some later event is waiting but nextSeq is missing: wait gap_timeout_ms, then give the slot up.
  armGap() {
    if (this.gapTimer || this.pending.size === 0 || this.pending.has(this.nextSeq)) return;
    const missing = this.nextSeq;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      if (this.nextSeq === missing && !this.pending.has(missing)) {
        console.log(`[gap] ${this.id} giving up seq ${missing}`);
        this.nextSeq++;
      }
      this.drain();
    }, this.gapMs);
  }

  clearGap() {
    if (this.gapTimer) { clearTimeout(this.gapTimer); this.gapTimer = null; }
  }

  // ---------- processing (always in seq order) ----------

  async process(ev, arrived) {
    const t = toSec(ev.ts);
    let res;
    if (ev.type === 'SESSION_START') {
      this.setRuleset(ev.config.rules);
      await this.waitCompile(arrived);
      res = ack();
    } else if (ev.type === 'RULES_UPDATE') {
      this.setRuleset(ev.rules);
      await this.waitCompile(arrived);
      res = ack();
    } else if (ev.type === 'ANALYST_VERDICT') {
      this.applyVerdict(ev);
      res = ack();
    } else if (MONEY_IN.has(ev.type) || MONEY_OUT.has(ev.type)) {
      res = await this.money(ev, t, arrived);
    } else {
      if (ev.type === 'SESSION_END') this.ended = true;
      res = ack();
    }
    this.history.push({ ev, t });
    this.processed.set(ev.seq, { ev, decision: res.body.decision });
    return res;
  }

  setRuleset(ruleset) {
    const entry = { ruleset, compiled: undefined, prev: this.active };
    entry.promise = this.compiler.compile(ruleset).then(
      (c) => { entry.compiled = c; return c; },
      (e) => { console.error('[compile] FAILED:', e.message); entry.compiled = null; return null; },
    );
    this.active = entry;
  }

  async waitCompile(arrived) {
    const e = this.active;
    if (!e || e.compiled !== undefined) return;
    const left = arrived + COMPILE_WAIT_MS - Date.now();
    if (left > 0) await Promise.race([e.promise, sleep(left)]);
  }

  // The ruleset in force. If it could not be compiled (yet), the previous one stays in force;
  // if there is none, only the default applies.
  async rulesFor(arrived) {
    await this.waitCompile(arrived);
    const e = this.active;
    if (!e) return { default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] };
    if (e.compiled) return e.compiled;
    console.warn(`[rules] ${this.id}: ruleset ${e.ruleset.version} not ready, using fallback`);
    let p = e.prev;
    while (p && !p.compiled) p = p.prev;
    if (p) return p.compiled;
    let first = e;
    while (first.prev) first = first.prev;
    return { default: first.ruleset.default, rules: [] };
  }

  applyVerdict(ev) {
    const ref = this.processed.get(ev.ref_seq);
    if (!ref) return; // never processed, given up or still in the future
    const h = this.holds.get(ev.ref_seq);
    if (h && h.open) {
      h.open = false;
      if (ev.verdict === 'FRAUD') {
        this.accounts.get(h.account).balance += h.amount; // released
      } else if (h.to) {
        const r = this.accounts.get(h.to); // captured; internal transfer now credits the receiver
        if (r) r.balance += h.amount;
      }
    }
    if (ev.verdict === 'FRAUD' && ref.ev.type === 'TRANSFER') this.fraudPayees.add(ref.ev.counterparty.account_id);
  }

  fact(name, ev, t, acct) {
    if (name.startsWith('event.')) return getPath(ev, name.slice(6));
    const isTransfer = ev.type === 'TRANSFER';
    switch (name) {
      case 'account.balance':
        return acct.balance;
      case 'txn.hour':
        return Number(ev.ts.slice(11, 13));
      case 'txn.geo_is_home':
        return typeof ev.geo === 'string' ? ev.geo === ev.customer.home_geo : null;
      case 'txn.amount_pct_of_monthly_avg':
        return Math.floor((ev.amount * 100) / Math.max(1, ev.customer.avg_monthly_out));
      case 'counterparty.is_new':
        return isTransfer ? ev.counterparty.first_seen === null : null;
      case 'counterparty.first_seen_days':
        if (!isTransfer || !present(ev.counterparty.first_seen)) return null;
        return dayNumber(ev.ts.slice(0, 10)) - dayNumber(ev.counterparty.first_seen);
      case 'counterparty.confirmed_fraud':
        return isTransfer ? this.fraudPayees.has(ev.counterparty.account_id) : null;
      case 'counterparty.mins_since_beneficiary_add': {
        if (!isTransfer) return null;
        for (let i = this.history.length - 1; i >= 0; i--) {
          const h = this.history[i];
          if (h.ev.type === 'BENEFICIARY_ADD' && h.ev.customer.id === ev.customer.id
            && h.ev.beneficiary.account_id === ev.counterparty.account_id) {
            return Math.floor((t - h.t) / 60);
          }
        }
        return null;
      }
      default:
        break;
    }
    if (FEATURES[name]) return computeFeature(name, ev, t, this.history);
    return null; // not in the keyword table -> missing
  }

  async money(ev, t, arrived) {
    const acct = this.accounts.get(ev.account_id);
    const amount = ev.amount;

    // 1. money coming in
    if (MONEY_IN.has(ev.type)) {
      acct.balance += amount;
      return moneyRes('APPROVE', ['NONE'], [], [], acct.balance, {}, `${ev.type}: ${amount} Taka credited to ${acct.id}.`);
    }
    // 2. frozen
    if (acct.frozen) {
      return moneyRes('DECLINE', ['ACCOUNT_FROZEN'], [], [], acct.balance, {}, `DECLINE: account ${acct.id} is frozen.`);
    }
    // 3. funds
    if (acct.balance < amount) {
      return moneyRes('DECLINE', ['INSUFFICIENT_FUNDS'], [], [], acct.balance, {}, `DECLINE: available balance ${acct.balance} is lower than ${amount}.`);
    }

    // 4. rule engine
    const rs = await this.rulesFor(arrived);
    const cache = new Map();
    const val = (name) => {
      if (!cache.has(name)) {
        const v = this.fact(name, ev, t, acct);
        cache.set(name, v === undefined ? null : v);
      }
      return cache.get(name);
    };
    const matched = [];
    for (const r of rs.rules) {
      if (evalCond(r.when, val)) {
        matched.push(r);
        if (r.stop) break;
      }
    }
    const facts = {};
    for (const r of rs.rules) {
      for (const f of r.facts) if (FEATURES[f] || BUILTINS.has(f)) facts[f] = val(f);
    }

    let decision;
    let reasons;
    if (matched.length === 0) {
      decision = rs.default.decision;
      reasons = [rs.default.reason];
    } else {
      decision = matched.reduce((d, r) => (SEVERITY[r.then.decision] > SEVERITY[d] ? r.then.decision : d), 'APPROVE');
      reasons = combineReasons(matched);
    }
    const matchedIds = matched.map((r) => r.id);

    // 5. hold capacity (per Dhaka clock hour in which the event happened)
    if (decision === 'HOLD') {
      const hour = ev.ts.slice(0, 13);
      const used = this.holdsPerHour.get(hour) || 0;
      if (used >= this.capacity) {
        decision = 'APPROVE';
        reasons = ['HOLD_CAPACITY_EXCEEDED'];
      } else {
        this.holdsPerHour.set(hour, used + 1);
      }
    }

    // 6. freeze
    let actions = [];
    if (decision === 'DECLINE' && matched.some((r) => r.then.decision === 'DECLINE' && r.then.freeze)) {
      actions = [{ type: 'FREEZE', account_id: acct.id }];
      acct.frozen = true;
    }

    // 7. apply money effect
    const internalTo = ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' ? ev.counterparty.account_id : null;
    if (decision === 'APPROVE') {
      acct.balance -= amount;
      if (internalTo && this.accounts.has(internalTo)) this.accounts.get(internalTo).balance += amount;
    } else if (decision === 'HOLD') {
      acct.balance -= amount;
      this.holds.set(ev.seq, { account: acct.id, amount, to: internalTo, open: true });
    }

    const factText = Object.entries(facts).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
    const explanation = matched.length
      ? `${decision} by ${matchedIds.join(', ')} (${reasons.join(', ')}); facts: ${factText}.`
      : `${decision}: no rule matched (default); facts: ${factText}.`;
    return moneyRes(decision, reasons, matchedIds, actions, acct.balance, facts, explanation);
  }
}

// Reason codes of the matched rules, in evaluation order, without repeats.
// NONE is only reported when nothing else is.
function combineReasons(matched) {
  const out = [];
  for (const r of matched) if (!out.includes(r.then.reason)) out.push(r.then.reason);
  const real = out.filter((x) => x !== 'NONE');
  return real.length ? real : ['NONE'];
}

module.exports = { Session };