import { add, incoming, outgoing, subtract } from './domain.js';
import { evaluateRules, explain } from './rules.js';

export const ack = () => ({ decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });

export function createLedger(config) {
  return {
    accounts: new Map(config.accounts.map(account => [account.account_id, { ...account }])),
    holds: new Map(),
    holdCapacity: config.hold_capacity_per_hour,
    holdsByHour: new Map(),
    frozen: new Set(),
    fraudPayees: new Set(),
    history: [],
    events: new Map(),
  };
}

function credit(state, accountId, amount) {
  const account = state.accounts.get(accountId);
  account.balance = add(account.balance, amount);
}

function creditRecipient(state, event) {
  if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
    credit(state, event.counterparty.account_id, event.amount);
  }
}

function resolveVerdict(state, event) {
  const original = state.events.get(event.ref_seq);
  if (!original) return;
  const held = state.holds.get(event.ref_seq);
  if (event.verdict === 'FRAUD') {
    if (original.type === 'TRANSFER') state.fraudPayees.add(original.counterparty.account_id);
    if (held) credit(state, held.account_id, held.amount);
  } else if (held) {
    creditRecipient(state, held);
  }
  if (held) state.holds.delete(event.ref_seq);
}

const hourKey = event => event.ts.slice(0, 13);
const holdCount = (state, event) => state.holdsByHour.get(hourKey(event)) ?? 0;

export function remember(state, event) {
  state.history.push(event);
  state.events.set(event.seq, event);
}

function applyDecision(state, event, result) {
  if (incoming.has(event.type)) {
    credit(state, event.account_id, event.amount);
  } else if (event.type === 'ANALYST_VERDICT') {
    resolveVerdict(state, event);
  } else if (outgoing.has(event.type)) {
    if (result.decision === 'DECLINE') {
      if (result.actions.some(action => action.type === 'FREEZE')) state.frozen.add(event.account_id);
      return;
    }
    const account = state.accounts.get(event.account_id);
    account.balance = subtract(account.balance, event.amount);
    if (result.decision === 'APPROVE') {
      creditRecipient(state, event);
    } else {
      state.holdsByHour.set(hourKey(event), holdCount(state, event) + 1);
      state.holds.set(event.seq, event);
    }
  }
}

export function replayCommitted(state, event, result) {
  if (result.status === 200) applyDecision(state, event, result.body);
  remember(state, event);
}

export function processEvent(state, event, ruleset, trace) {
  const result = ack();
  const money = incoming.has(event.type) || outgoing.has(event.type);
  const account = money ? state.accounts.get(event.account_id) : null;

  if (incoming.has(event.type)) {
    result.decision = 'APPROVE';
  } else if (outgoing.has(event.type)) {
    if (state.frozen.has(event.account_id)) {
      result.decision = 'DECLINE';
      result.reason_codes = ['ACCOUNT_FROZEN'];
    } else if (account.balance < event.amount) {
      result.decision = 'DECLINE';
      result.reason_codes = ['INSUFFICIENT_FUNDS'];
    } else {
      decideOutgoing(state, event, ruleset, result, trace);
    }
  }

  applyDecision(state, event, result);
  remember(state, event);
  if (money) {
    result.balance_after = account.balance;
    result.explanation = explain(result);
  }
  return result;
}

function decideOutgoing(state, event, ruleset, result, trace) {
  const { freeze, ...rules } = evaluateRules(ruleset, event, state, trace);
  Object.assign(result, rules);
  if (result.decision === 'HOLD' && holdCount(state, event) >= state.holdCapacity) {
    result.decision = 'APPROVE';
    result.reason_codes = ['HOLD_CAPACITY_EXCEEDED'];
  }
  if (result.decision === 'DECLINE' && freeze) {
    result.actions.push({ type: 'FREEZE', account_id: event.account_id });
  }
}
