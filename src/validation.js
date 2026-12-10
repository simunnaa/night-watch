import { decisions, incoming, outgoing, reasons, isInteger, isObject } from './domain.js';

const validDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const asDate = new Date(value);
  return Number.isFinite(+asDate) && asDate.toISOString().slice(0, 10) === value;
};
const checks = {
  string: value => typeof value === 'string',
  bool: value => typeof value === 'boolean',
  positive: value => isInteger(value) && value > 0,
  nonnegative: value => isInteger(value) && value >= 0,
  index: value => Number.isSafeInteger(value) && value > 0,
  timer: value => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647,
  date: validDate,
  timestamp: value => typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\+06:00$/.test(value) &&
    validDate(value.slice(0, 10)),
};
const envelope = { session_id: 'string', seq: 'index', type: 'string', ts: 'timestamp', received_at: 'timestamp' };
const customer = {
  id: 'string',
  segment: ['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL'],
  age_band: ['18-25', '26-35', '36-45', '46-59', '60+'],
  avg_monthly_out: 'nonnegative', home_geo: 'string',
  account_age_days: 'nonnegative', last_active_days: 'nonnegative',
};
const payee = { account_id: 'string', bank: 'string', name: 'string' };
const money = { customer, account_id: 'string', amount: 'positive' };
const types = {
  SESSION_START: { config: {
    night_start: 'timestamp', night_end: 'timestamp', hold_capacity_per_hour: 'nonnegative',
    gap_timeout_ms: 'timer', accounts: { arrayOf: { account_id: 'string', customer_id: 'string', balance: 'nonnegative' } },
    rules: { opaqueObject: true },
  } },
  SESSION_END: {},
  RULES_UPDATE: { rules: { opaqueObject: true } },
  ANALYST_VERDICT: { ref_seq: 'index', verdict: ['FRAUD', 'LEGIT'] },
  BENEFICIARY_ADD: { customer, beneficiary: payee },
  LOGIN: { customer, device_id: 'string', geo: 'string', success: 'bool' },
  DEVICE_CHANGE: { customer, old_device_id: 'string', new_device_id: 'string' },
  PASSWORD_RESET: { customer, device_id: 'string', method: 'string' },
  SIM_SWAP: { customer },
  SALARY_CREDIT: { ...money, source: 'string' },
  REMITTANCE_IN: { ...money, source_country: 'string' },
  TRANSFER: {
    ...money, rail: ['NPSB', 'BEFTN', 'RTGS', 'INTERNAL'], device_id: 'string', geo: 'string',
    counterparty: { ...payee, first_seen: { nullable: 'date' } },
    memo: { optional: 'string' },
  },
  MFS_CASHOUT: { ...money, agent_id: 'string', geo: 'string', memo: { optional: 'string' } },
  CARD_TXN: {
    ...money, card_id: 'string', entry_mode: ['ONLINE', 'POS'],
    merchant: { id: 'string', category: 'string', country: 'string' },
  },
  BILL_PAY: { ...money, biller_category: 'string' },
};

function project(value, schema) {
  if (!isObject(value)) throw new Error('INVALID_FIELD');
  const entries = [];
  for (const [key, type] of Object.entries(schema)) {
    if (!Object.hasOwn(value, key)) {
      if (type.optional) continue;
      throw new Error('MISSING_FIELD');
    }
    const item = value[key];
    if (item === null) {
      if (!type.nullable && !type.optional) throw new Error('MISSING_FIELD');
      entries.push([key, null]);
      continue;
    }
    entries.push([key, check(item, type.optional ?? type.nullable ?? type)]);
  }
  return Object.fromEntries(entries);
}

function check(value, type) {
  if (typeof type === 'string') {
    if (!checks[type](value)) throw new Error('INVALID_FIELD');
  } else if (Array.isArray(type)) {
    if (!type.includes(value)) throw new Error('INVALID_FIELD');
  } else if (type.arrayOf) {
    if (!Array.isArray(value)) throw new Error('INVALID_FIELD');
    return value.map(item => project(item, type.arrayOf));
  } else if (!type.opaqueObject) {
    return project(value, type);
  } else if (!isObject(value)) {
    throw new Error('INVALID_FIELD');
  }
  return value;
}

export function validate(raw) {
  if (!isObject(raw)) throw new Error('MALFORMED_JSON');
  const header = project(raw, envelope);
  if (!Object.hasOwn(types, header.type)) throw new Error('UNKNOWN_TYPE');
  const event = { ...header, ...project(raw, types[header.type]) };
  if (event.received_at < event.ts || (event.type === 'SESSION_START') !== (event.seq === 1)) {
    throw new Error('INVALID_FIELD');
  }
  if (event.type === 'SESSION_START') {
    const { accounts, night_start, night_end } = event.config;
    if (night_end <= night_start ||
        new Set(accounts.map(account => account.account_id)).size !== accounts.length ||
        new Set(accounts.map(account => account.customer_id)).size !== accounts.length) {
      throw new Error('INVALID_FIELD');
    }
  }
  if (event.type === 'RULES_UPDATE' || event.type === 'SESSION_START') {
    const ruleset = event.rules ?? event.config.rules;
    if (typeof ruleset.version !== 'string' || !Array.isArray(ruleset.rules) ||
        !decisions.includes(ruleset.default?.decision) || !reasons.includes(ruleset.default?.reason) ||
        ruleset.rules.some(rule => !isObject(rule) || typeof rule.id !== 'string' ||
          !isInteger(rule.priority) || typeof rule.enabled !== 'boolean' || typeof rule.text !== 'string')) {
      throw new Error('INVALID_FIELD');
    }
  }
  return event;
}

export function validateAccounts(event, accounts) {
  if (!incoming.has(event.type) && !outgoing.has(event.type)) return;
  if (!accounts.has(event.account_id) ||
      (event.rail === 'INTERNAL' && !accounts.has(event.counterparty.account_id))) {
    throw new Error('UNKNOWN_ACCOUNT');
  }
  if (accounts.get(event.account_id).customer_id !== event.customer.id ||
      (event.rail === 'INTERNAL' && event.account_id === event.counterparty.account_id)) {
    throw new Error('INVALID_FIELD');
  }
}
