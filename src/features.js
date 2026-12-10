import { add, normalizeInteger, outgoing, readPath } from './domain.js';

const minute = 60_000;
const day = 86_400_000;
const account = 'account_id';
const customer = 'customer.id';
const device = 'device_id';
const card = 'card_id';
const payee = 'counterparty.account_id';
const out = [...outgoing];
const failed = event => event.success === false;
const succeeded = event => event.success === true;
const dateTick = value => Date.parse(value);
const minutesSince = (earlier, current) => Math.floor((dateTick(current.ts) - dateTick(earlier.ts)) / minute);

const types = text => text.split(' ');
const count = events => events.length;
const sum = events => events.reduce((total, event) => event.amount == null ? total : add(total, event.amount), 0);
const max = events => events.reduce((largest, event) =>
  event.amount != null && (largest === null || event.amount > largest) ? event.amount : largest, null);
const distinct = path => events => new Set(events.map(event => readPath(event, path)).filter(value => value !== null)).size;

function window(key, eligible, width, aggregate, includeCurrent = false, filter = () => true) {
  return (event, history) => {
    const currentKey = readPath(event, key);
    if (currentKey === null) return null;
    const end = dateTick(event.ts);
    const start = end - width * minute;
    const qualifies = row => eligible.includes(row.type) && readPath(row, key) === currentKey && filter(row);
    const rows = [];
    for (let index = history.length - 1; index >= 0; index--) {
      const earlier = history[index];
      const time = dateTick(earlier.ts);
      if (time < start) break;
      if (time <= end && qualifies(earlier)) rows.push(earlier);
    }
    if (includeCurrent && qualifies(event)) rows.push(event);
    return aggregate(rows);
  };
}

function latest(key, eligible, output, filter = () => true) {
  return (event, history) => {
    const value = readPath(event, key);
    if (value === null) return null;
    const earlier = history.findLast(row =>
      eligible.includes(row.type) && readPath(row, key) === value && filter(row));
    return earlier ? output(earlier, event) : null;
  };
}

const features = new Map(Object.entries({
  agents_90m: window(account, ['MFS_CASHOUT'], 90, distinct('agent_id'), true),
  bills_20m: window(account, ['BILL_PAY'], 20, count),
  card_30m: window(card, ['CARD_TXN'], 30, count),
  card_cnt_5m: window(card, ['CARD_TXN'], 5, count),
  card_count_10m: window(card, ['CARD_TXN'], 10, count),
  card_max_120m: window(card, ['CARD_TXN'], 120, max, true),
  card_max_30m: window(card, ['CARD_TXN'], 30, max),
  card_txn_15m: window(card, ['CARD_TXN'], 15, count),
  cash_count_60m: window(customer, ['MFS_CASHOUT'], 60, count),
  cash_max_45m: window(account, ['MFS_CASHOUT'], 45, max),
  cashouts_10m: window(account, ['MFS_CASHOUT'], 10, count),
  cp_senders_30m: window(payee, ['TRANSFER'], 30, distinct(account), true),
  cust_amt_60m: window(customer, types('TRANSFER LOGIN'), 60, sum),
  dev_big_60m: window(device, types('TRANSFER MFS_CASHOUT'), 60, count, false, row => row.amount >= 10000),
  dev_fail_30m: window(device, ['LOGIN'], 30, count, false, failed),
  dev_people_60m: window(device, types('LOGIN TRANSFER'), 60, distinct(customer)),
  devices_60m: window(customer, ['LOGIN'], 60, distinct(device)),
  failed_25m: window(customer, ['LOGIN'], 25, count, false, failed),
  last_memo: latest(account, ['TRANSFER'], row => row.memo ?? null),
  last_out_memo: latest(account, types('TRANSFER MFS_CASHOUT'), row => row.memo ?? null),
  last_reset_method: latest(customer, ['PASSWORD_RESET'], row => row.method),
  mins_since_device_change: latest(customer, ['DEVICE_CHANGE'], minutesSince),
  mins_since_fail: latest(customer, ['LOGIN'], minutesSince, failed),
  mins_since_login: latest(customer, ['LOGIN'], minutesSince, succeeded),
  mins_since_out: latest(account, out, minutesSince),
  mins_since_reset: latest(customer, ['PASSWORD_RESET'], minutesSince),
  mins_since_sim_swap: latest(customer, ['SIM_SWAP'], minutesSince),
  new_device: latest(customer, ['DEVICE_CHANGE'], row => row.new_device_id),
  out_cnt_60m: window(account, out, 60, count),
  out_new_sum_90m: window(account, ['TRANSFER'], 90, sum, false, row => row.counterparty.first_seen == null),
  out_sum_30m_inc: window(account, out, 30, sum, true),
  payers_60m: window(payee, ['TRANSFER'], 60, distinct(account)),
  senders_15m: window(payee, ['TRANSFER'], 15, distinct(account), true),
  senders_to_cp_60m: window(payee, ['TRANSFER'], 60, distinct(account), true),
  small_card_10m: window(card, ['CARD_TXN'], 10, count, false, row => row.amount <= 100),
  tr_max_60m: window(account, ['TRANSFER'], 60, max),
}));
for (const width of [20, 30, 45, 60]) {
  features.set(`failed_logins_${width}m`, window(customer, ['LOGIN'], width, count, false, failed));
}
for (const width of [10, 15, 20, 25, 30]) {
  features.set(`out_count_${width}m`, window(account, out, width, count));
}
for (const width of [15, 30, 60, 90]) {
  features.set(`out_sum_${width}m`, window(account, out, width, sum));
}

export const eventFields = new Set(`
  type amount account_id customer.id customer.segment customer.age_band customer.account_age_days
  customer.last_active_days customer.avg_monthly_out customer.home_geo geo device_id rail memo
  counterparty.account_id counterparty.bank counterparty.name counterparty.first_seen agent_id card_id
  merchant.id merchant.category merchant.country entry_mode biller_category source source_country
  success old_device_id new_device_id method beneficiary.account_id beneficiary.bank beneficiary.name
  ref_seq verdict
`.trim().split(/\s+/));

const builtIns = new Map(Object.entries({
  'account.balance': (event, state) => state.accounts.get(event.account_id).balance,
  'txn.hour': event => Number(event.ts.slice(11, 13)),
  'txn.geo_is_home': event => event.geo == null ? null : event.geo === event.customer.home_geo,
  'txn.amount_pct_of_monthly_avg': event => normalizeInteger(
    BigInt(event.amount) * 100n / BigInt(event.customer.avg_monthly_out || 1)),
  'counterparty.is_new': event => event.counterparty.first_seen === null,
  'counterparty.first_seen_days': event => event.counterparty.first_seen == null ? null :
    (dateTick(event.ts.slice(0, 10)) - dateTick(event.counterparty.first_seen)) / day,
  'counterparty.confirmed_fraud': (event, state) => state.fraudPayees.has(event.counterparty.account_id),
  'counterparty.mins_since_beneficiary_add': (event, state) => {
    const earlier = state.history.findLast(row => row.type === 'BENEFICIARY_ADD' &&
      row.customer.id === event.customer.id && row.beneficiary.account_id === event.counterparty.account_id);
    return earlier ? minutesSince(earlier, event) : null;
  },
}));

export const reportedFacts = new Set([...builtIns.keys(), ...[...features.keys()].map(name => `f.${name}`)]);

export function factValue(keyword, event, state) {
  if (keyword.startsWith('event.') && eventFields.has(keyword.slice(6))) {
    return readPath(event, keyword.slice(6));
  }
  if (keyword.startsWith('f.')) return features.get(keyword.slice(2))?.(event, state.history) ?? null;
  if (keyword.startsWith('counterparty.') && event.type !== 'TRANSFER') return null;
  return builtIns.get(keyword)?.(event, state) ?? null;
}
