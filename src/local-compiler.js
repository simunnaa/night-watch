import { normalizeInteger, parse } from './domain.js';
import { reportedFacts } from './features.js';

const atom = (fact, op, value) => ({ fact, op, value });
const number = value => normalizeInteger(BigInt(value));
const failure = () => new Error('The local compiler could not resolve this wording');
const reasonWords = '(?:an? )?(account takeover|mule activity|social engineering scam|card testing|dormant reactivation)';
const outcome = new RegExp(
  '\\b(approve|hold|decline) it(?: for the analysts)?(?: as ' + reasonWords + '| with no fraud reason)', 'i');
const stopWords = /\b(don['’]t|do not) check any further rules\b/i;
const continueWords = /\bkeep checking the rest\b/i;
const freezeWords = /\bfreeze the account\b/i;
const quoted = /"(?:\\.|[^"\\])*"/g;
const nameMap = new Map([
  ['transfer', 'TRANSFER'], ['mfs cash-out', 'MFS_CASHOUT'], ['card payment', 'CARD_TXN'],
  ['bill payment', 'BILL_PAY'], ['login', 'LOGIN'], ['salary credit', 'SALARY_CREDIT'],
  ['incoming remittance', 'REMITTANCE_IN'], ['analyst verdict', 'ANALYST_VERDICT'],
  ['sim swap', 'SIM_SWAP'], ['device change', 'DEVICE_CHANGE'], ['password reset', 'PASSWORD_RESET'],
  ['beneficiary add', 'BENEFICIARY_ADD'], ['elderly', 'ELDERLY'], ['student', 'STUDENT'],
  ['salaried', 'SALARIED'], ['business', 'BUSINESS'], ['expat family', 'EXPAT_FAMILY'],
  ['general', 'GENERAL'], ['point of sale', 'POS'], ['online', 'ONLINE'], ['pos', 'POS'],
  ['rtgs', 'RTGS'], ['npsb', 'NPSB'], ['beftn', 'BEFTN'], ['internal', 'INTERNAL'],
  ['fraud', 'FRAUD'], ['legit', 'LEGIT'],
]);

const fieldPatterns = [
  [/\b(balance|funds available|available funds)\b/, 'account.balance'],
  [/\b(amount|payment|transfer)\b.*\b(percent|percentage)\b.*\b(monthly|average)\b/, 'txn.amount_pct_of_monthly_avg'],
  [/\b(hour|dhaka clock hour)\b/, 'txn.hour'],
  [/\b(geo matches|from (?:the )?home|geo is home|usual city|home city)\b/, 'txn.geo_is_home'],
  [/\b(confirmed fraud|confirmed fraudster|confirmed by (?:the )?analysts)\b/, 'counterparty.confirmed_fraud'],
  [/\b(first paid|first seen)\b.*\bdays?\b|\bdays?\b.*\b(first paid|first seen)\b/, 'counterparty.first_seen_days'],
  [/\bminutes?\b.*\bbeneficiary\b/, 'counterparty.mins_since_beneficiary_add'],
  [/\b(latest|last|previous)\b.*\b(?:memo|note)\b.*\b(?:cash-out|outgoing)\b/, 'f.last_out_memo'],
  [/\b(latest|last|previous)\b.*\b(?:memo|note)\b|\b(?:memo|note)\b.*\b(?:latest|last|previous)\b/, 'f.last_memo'],
  [/\b(latest|last|previous)\b.*\breset\b.*\bmethod\b/, 'f.last_reset_method'],
  [/\b(latest|last|previous)\b.*\bnew device\b/, 'f.new_device'],
  [/\b(?:never paid|new payee|payee is new)\b/, 'counterparty.is_new'],
  [/\b(?:risk score|custom score|ip address|fingerprint)\b/, 'unknown.unsupported_fact'],
  [/\bmerchant(?:'s)? category\b/, 'event.merchant.category'],
  [/\bmerchant(?:'s)? country\b/, 'event.merchant.country'],
  [/\bmerchant(?:'s)? (?:id|identifier)\b/, 'event.merchant.id'],
  [/\bpayee(?:'s)? (?:name|bank|account)\b/, phrase =>
    'event.counterparty.' + (phrase.includes('account') ? 'account_id' : phrase.includes('bank') ? 'bank' : 'name')],
  [/\bfirst (?:seen|paid)\b/, 'event.counterparty.first_seen'],
  [/\bbeneficiary(?:'s)? (?:name|bank|account)\b/, phrase =>
    'event.beneficiary.' + (phrase.includes('account') ? 'account_id' : phrase.includes('bank') ? 'bank' : 'name')],
  [/\b(?:biller|bill) category\b/, 'event.biller_category'],
  [/\b(?:source|origin) country\b/, 'event.source_country'],
  [/\bsalary source\b/, 'event.source'],
  [/\b(?:password )?reset method\b/, 'event.method'],
  [/\b(?:entry mode|card mode)\b/, 'event.entry_mode'],
  [/\b(?:rail|payment network)\b/, 'event.rail'],
  [/\b(?:customer )?segment\b/, 'event.customer.segment'],
  [/\bage (?:band|group)\b/, 'event.customer.age_band'],
  [/\b(?:account age|days since.*open)\b/, 'event.customer.account_age_days'],
  [/\b(?:days since.*activ|(?:last active|inactivity|inactive) days)\b/, 'event.customer.last_active_days'],
  [/\b(?:monthly average|average monthly)\b/, 'event.customer.avg_monthly_out'],
  [/\b(?:memo|customer note)\b/, 'event.memo'],
  [/\b(?:amount|taka)\b/, 'event.amount'],
  [/\b(?:event|transaction) type\b/, 'event.type'],
  [/\b(?:verdict)\b/, 'event.verdict'],
  [/\b(?:login success|successful login)\b/, 'event.success'],
  [/\b(?:new device)\b/, 'event.new_device_id'],
  [/\b(?:old device)\b/, 'event.old_device_id'],
  [/\b(?:device|card|agent|customer|account) (?:id|identifier)\b/, phrase => {
    const entity = phrase.match(/\b(device|card|agent|customer|account) (?:id|identifier)\b/)[1];
    return entity === 'customer' ? 'event.customer.id' : 'event.' + entity + '_id';
  }],
  [/\b(?:geo|location|city|district)\b/, 'event.geo'],
];

function featureFor(phrase, width) {
  const included = /\b(?:include[sd]?|including|counts?) (?:the |this )?(?:current|this (?:one|event)|current (?:event|payment))\b/.test(phrase);
  const distinct = /\b(?:different|distinct|unique)\b/.test(phrase);
  const largest = /\b(?:largest|maximum|biggest)\b/.test(phrase);
  const total = /\b(?:sum|total amount|total taka|amount sent)\b/.test(phrase);
  const byDevice = /\b(?:same|this) device\b|\bdevice used\b/.test(phrase);
  const cash = /\bcash-?outs?\b/.test(phrase);
  const cards = /\bcard payments?\b/.test(phrase);
  const transfers = /\btransfers?\b/.test(phrase);
  const bills = /\bbill payments?\b/.test(phrase);
  let name;
  if (/\b(?:failed (?:to )?log(?:ins?| in)|unsuccessful logins?)\b/.test(phrase)) {
    name = byDevice ? 'dev_fail_' + width + 'm' : width === 25 ? 'failed_25m' : 'failed_logins_' + width + 'm';
  } else if (/\boutgoing (?:payments?|transactions?)\b/.test(phrase) || cards && cash && transfers && bills) {
    name = total ? (included ? (width === 30 ? 'out_sum_30m_inc' : undefined) : 'out_sum_' + width + 'm') :
      width === 60 ? 'out_cnt_60m' : 'out_count_' + width + 'm';
  } else if (distinct && /\bagents?\b/.test(phrase)) {
    if (included) name = 'agents_' + width + 'm';
  } else if (distinct && /\b(?:payee|recipient)\b/.test(phrase)) {
    if (included) name = ({15:'senders_15m', 30:'cp_senders_30m', 60:'senders_to_cp_60m'})[width];
    else name = 'payers_' + width + 'm';
  } else if (distinct && byDevice && /\b(?:customers?|people)\b/.test(phrase)) {
    name = 'dev_people_' + width + 'm';
  } else if (distinct && /\bdevices?\b/.test(phrase)) {
    name = 'devices_' + width + 'm';
  } else if (byDevice && cash && transfers && /\b10000\b/.test(phrase)) {
    name = 'dev_big_' + width + 'm';
  } else if (cards) {
    if (largest) name = !included && width === 120 ? undefined : 'card_max_' + width + 'm';
    else if (/\b100\b/.test(phrase)) name = 'small_card_' + width + 'm';
    else if (!included) name = ({5:'card_cnt_5m', 10:'card_count_10m', 15:'card_txn_15m', 30:'card_30m'})[width];
  } else if (cash) {
    if (largest) name = 'cash_max_' + width + 'm';
    else if (/\b(?:customer|person)\b/.test(phrase)) name = 'cash_count_' + width + 'm';
    else name = 'cashouts_' + width + 'm';
  } else if (bills) {
    name = 'bills_' + width + 'm';
  } else if (transfers && largest) {
    name = 'tr_max_' + width + 'm';
  } else if (transfers && total && /\b(?:new|never paid|first seen)\b/.test(phrase)) {
    name = 'out_new_sum_' + width + 'm';
  } else if (transfers && total && /\blogins?\b/.test(phrase)) {
    name = 'cust_amt_' + width + 'm';
  }
  if (!name) throw failure();
  return reportedFacts.has('f.' + name) ? 'f.' + name : 'unknown.' + name;
}

function inferFact(phrase) {
  const text = phrase.toLowerCase().replaceAll('’', "'");
  const window = text.match(/\b(?:in|during|over|for) (?:the )?(?:previous |preceding |last )?(\d+) minutes?\b/);
  if (window) return featureFor(text, Number(window[1]));
  if (/\bminutes?\b/.test(text) && /\bsince\b/.test(text)) {
    if (/\bsim (?:swap|was swapped)\b/.test(text)) return 'f.mins_since_sim_swap';
    if (/\bdevice change\b/.test(text)) return 'f.mins_since_device_change';
    if (/\breset\b/.test(text)) return 'f.mins_since_reset';
    if (/\bfailed login\b/.test(text)) return 'f.mins_since_fail';
    if (/\bsuccessful login\b/.test(text)) return 'f.mins_since_login';
    if (/\boutgoing payments?\b/.test(text)) return 'f.mins_since_out';
  }
  const match = fieldPatterns.find(([pattern]) => pattern.test(text));
  if (!match) throw failure();
  return typeof match[1] === 'string' ? match[1] : match[1](text);
}

function literal(text) {
  const value = text.trim().replace(/^(?:(?:the )?(?:number|string|boolean)\s+)/i, '').replace(/\s+Taka$/i, '');
  if (/^-?\d+$/.test(value)) return number(value);
  if (/^(?:true|false|null)$/i.test(value)) return parse(value.toLowerCase());
  if (/^"(?:\\.|[^"\\])*"$/.test(value)) return parse(value);
  const name = nameMap.get(value.toLowerCase());
  if (name !== undefined) return name;
  if (/^(?:18-25|26-35|36-45|46-59|60\+)$/.test(value)) return value;
  throw failure();
}

function listValues(text) {
  if (/^(?:an? )?empty list\b/i.test(text.trim())) return [];
  const values = text.match(quoted);
  if (values) {
    const leftover = text.replace(quoted, '').replace(/[\s,]|\band\b|\bor\b/g, '');
    if (leftover) throw failure();
    return values.map(literal);
  }
  return text.split(/\s*,\s*|\s+(?:and|or)\s+/i).filter(Boolean).map(literal);
}

const greater = /^(.*?)\s+(?:is\s+|equals?\s+|has\s+)?(at least|no more than|more than|less than)\s+(-?\d+)(?:\s+Taka)?$/i;
const bound = /^(.+?)\s+(?:is\s+|has\s+)?(-?\d+)(?:\s+Taka)?\s+or\s+(more|less)$/i;
const generalValue = /^(.+?)\s+(is not equal to|is something other than|is equal to|equals?|is)\s+(.+)$/i;
const boundOps = { 'at least': 'gte', 'no more than': 'lte', 'more than': 'gt', 'less than': 'lt' };

function simple(text) {
  const lower = text.toLowerCase();
  const count = text.match(/^(.+?)\s+(?:(at least|more than|less than|no more than)\s+)?(-?\d+)(?:\s+or\s+(more|less))?\s+(.*?)\s*(in|during|over)\s+(the\s+)?((?:previous |preceding |last )?\d+\s+minutes?.*)$/i);
  if (count && (count[2] || count[4])) {
    const phrase = [count[1], count[5], count[6], count[8]].join(' ');
    return atom(inferFact(phrase), count[2] ? boundOps[count[2].toLowerCase()] : count[4] === 'more' ? 'gte' : 'lte', number(count[3]));
  }
  const ago = text.match(/^(.+?)\s+(?:(at least|more than|less than|no more than)\s+)?(\d+) minutes? ago(?:\s+or\s+(more|less))?$/i);
  if (ago) {
    const prefix = ago[1].toLowerCase();
    const entry = [
      [/\bsim\b.*\bswap/, 'sim_swap'], [/\bdevice\b.*\bchang/, 'device_change'],
      [/\bpassword\b.*\breset/, 'reset'], [/\bfailed\b.*\blog/, 'fail'], [/\bsuccessful\b.*\blog/, 'login'],
      [/\boutgoing\b/, 'out'],
    ].find(([pattern]) => pattern.test(prefix));
    if (entry) {
      const op = ago[2] ? boundOps[ago[2].toLowerCase()] : ({more:'gte', less:'lte'})[ago[4]] ?? 'eq';
      return atom('f.mins_since_' + entry[1], op, number(ago[3]));
    }
  }
  if (/\btransfer to a (?:new payee|payee .+ never paid before)\b$/i.test(text)) {
    return atom('counterparty.is_new', 'eq', true);
  }
  if (/^(?:the )?payee (?:is (?:a )?)?(?:confirmed fraud|confirmed fraudster)$/i.test(text)) {
    return atom('counterparty.confirmed_fraud', 'eq', true);
  }
  if (/^(?:the )?(?:customer is |for )?(?:an? )?(?:student|salaried|business|elderly|expat family|general)(?: customer[s]?)?$/i.test(text)) {
    const segment = [...nameMap.keys()].find(name => new RegExp('\\b' + name + '\\b', 'i').test(text));
    return atom('event.customer.segment', 'eq', nameMap.get(segment));
  }
  if (/\b(?:aged|age band (?:is|equals)) 60 (?:or more|and above)$/i.test(text)) {
    return atom('event.customer.age_band', 'eq', '60+');
  }
  const rail = text.match(/^(?:it(?:'s| is) |the transfer is )?sent by (RTGS|NPSB|BEFTN|INTERNAL)$/i);
  if (rail) return atom('event.rail', 'eq', rail[1].toUpperCase());
  const eventType = text.match(/^(?:it(?:'s| is)|this is|the event is)\s+(?:an? )?(.+)$/i);
  if (eventType && nameMap.has(eventType[1].toLowerCase())) {
    return atom('event.type', 'eq', nameMap.get(eventType[1].toLowerCase()));
  }

  const missing = text.match(/^(.+?)\s+is missing or null$/i);
  if (missing) return atom(inferFact(missing[1]), 'is_missing', null);
  const listed = text.match(/^(.+?)\s+(is (?:one|none) of|contains any of these,\s*ignoring case)\s*(?:these)?\s*:?\s*(.+)$/i);
  if (listed) {
    const op = /contains/i.test(listed[2]) ? 'contains_any' : /none/i.test(listed[2]) ? 'not_in' : 'in';
    return atom(inferFact(listed[1]), op, listValues(listed[3]));
  }
  const comparison = text.match(greater);
  if (comparison) return atom(inferFact(comparison[1]), boundOps[comparison[2].toLowerCase()], number(comparison[3]));
  const inclusive = text.match(bound);
  if (inclusive) return atom(inferFact(inclusive[1]), inclusive[3].toLowerCase() === 'more' ? 'gte' : 'lte', number(inclusive[2]));
  const equal = text.match(generalValue);
  if (equal) return atom(inferFact(equal[1]), /not equal|other than/i.test(equal[2]) ? 'neq' : 'eq', literal(equal[3]));
  if (lower === 'true') return { all: [] };
  if (lower === 'false') return { any: [] };
  throw failure();
}

function mask(text) {
  return text.replace(quoted, match => ' '.repeat(match.length))
    .replace(/\([^()]*\)/g, match => ' '.repeat(match.length));
}

function pieces(text, separators) {
  const result = [];
  let start = 0;
  for (const match of mask(text).matchAll(separators)) {
    result.push(text.slice(start, match.index).trim());
    start = match.index + match[0].length;
  }
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
}

function condition(text) {
  text = text.trim().replace(/^[,:]\s*|\s*[,.;:]$/g, '')
    .split(/("(?:\\.|[^"\\])*")/).map((part, index) => index % 2 ? part : part.replaceAll('’', "'")).join('');
  text = text.replace(/^(?:that |on top of both of those\s+)/i, '');
  if (/^all of an empty list of conditions\b/i.test(text)) return { all: [] };
  if (/^any (?:one )?of an empty list of conditions\b/i.test(text)) return { any: [] };
  if (/^it is not the case that\b/i.test(text)) return { not: condition(text.replace(/^it is not the case that\s*/i, '')) };

  const group = text.match(/^(both|either|all of these\s*:|any one of these\s*:|(?:these )?(?:two|three|four|\d+) (?:things|conditions)\s*:)\s*(.+)$/i);
  if (group) {
    const any = /^(either|any)/i.test(group[1]);
    const isList = group[1].trim().endsWith(':');
    const { 2: children } = group;
    const parts = pieces(children, isList ? /,\s+(?:and\s+|or\s+)?|;\s+/gi :
      any ? /\s+or\s+(?!(?:more|less|null)\b)/gi : /\s+and\s+/gi);
    if (parts.length >= 2) return { [any ? 'any' : 'all']: parts.map(condition) };
    throw failure();
  }
  const commaParts = pieces(text, /[,;]\s+and\s+|[,;]\s+(?=(?:either|both|on top of)\b)/gi);
  if (commaParts.length > 1) return { all: commaParts.map(condition) };
  const andParts = pieces(text, /\s+and\s+/gi);
  if (andParts.length > 1) {
    try { return { all: andParts.map(condition) }; } catch { /* A value list can also contain “and”. */ }
  }
  return simple(text);
}

export function compileLocally(text) {
  const visible = text.replace(quoted, match => ' '.repeat(match.length));
  const effect = visible.match(outcome);
  const stops = stopWords.test(visible);
  if (!effect || stops === continueWords.test(visible)) throw failure();
  let expression;
  if (/^\s*if\b/i.test(visible)) {
    expression = text.slice(0, effect.index).replace(/^\s*if\s+/i, '').replace(/[,\s]*(?:then\s*)?$/i, '');
  } else if (/^\s*(?:approve|hold|decline) it\b/i.test(visible)) {
    const anchor = visible.match(/\b(?:when|if)\s+/i);
    if (!anchor) throw failure();
    const end = visible.match(/[.!?]\s+(?:once|when|then|and|don['’]t|keep|do not)\b/i);
    expression = text.slice(anchor.index + anchor[0].length, end?.index)
      .replace(/,?\s+and\s+(?:(?:don['’]t|do not) check any further rules|keep checking the rest)[.!]?$/i, '')
      .replace(/^\s*(?:these )?(two|three|four|\d+) (things|conditions) come together\s*:/i, '$1 $2:');
  } else {
    throw failure();
  }
  return {
    when: condition(expression),
    then: {
      decision: effect[1].toUpperCase(),
      reason: effect[2]?.toUpperCase().replaceAll(' ', '_') ?? 'NONE',
      freeze: freezeWords.test(visible),
    },
    stop: stops,
  };
}
