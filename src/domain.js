import { createHash } from 'node:crypto';

export const incoming = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
export const outgoing = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);
export const decisions = ['APPROVE', 'HOLD', 'DECLINE'];
export const reasons = [
  'NONE', 'ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM',
  'CARD_TESTING', 'DORMANT_REACTIVATION',
];

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isInteger = value => typeof value === 'bigint' || Number.isSafeInteger(value);
export const normalizeInteger = integer => {
  const number = Number(integer);
  return Number.isSafeInteger(number) ? number : integer;
};
export const add = (left, right) => normalizeInteger(BigInt(left) + BigInt(right));
export const subtract = (left, right) => normalizeInteger(BigInt(left) - BigInt(right));
export const parse = source => JSON.parse(source, (key, value, context) => {
  if (typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context.source)) {
    return normalizeInteger(BigInt(context.source));
  }
  return value;
});
export const stringify = (value, space) => JSON.stringify(value, (key, item) =>
  typeof item === 'bigint' ? JSON.rawJSON(String(item)) : item, space);

export function readPath(object, path) {
  for (const key of path.split('.')) {
    if (!isObject(object) || !Object.hasOwn(object, key)) return null;
    object = object[key];
  }
  return object ?? null;
}

export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export function eventFingerprint(event) {
  const { received_at, ...payload } = event;
  return createHash('sha256').update(stringify(canonical(payload))).digest('hex');
}
