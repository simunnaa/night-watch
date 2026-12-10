import { decisions, isInteger, isObject, reasons, stringify } from './domain.js';
import { eventFields, factValue, reportedFacts } from './features.js';

export const operators = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing']);
const orderedSeverity = ['APPROVE', 'HOLD', 'DECLINE'];
const normalizedText = value => value.normalize('NFC').toLowerCase();
const sameType = (left, right) => isInteger(left) && isInteger(right) || typeof left === typeof right;
const equals = (left, right) => isInteger(left) && isInteger(right) ?
  BigInt(left) === BigInt(right) : left === right;
const scalar = value => value === null || ['string', 'boolean'].includes(typeof value) || isInteger(value);

function compare(fact, op, value) {
  if (op === 'is_missing') return fact == null;
  if (fact == null) return false;
  switch (op) {
    case 'eq': return sameType(fact, value) && equals(fact, value);
    case 'neq': return sameType(fact, value) && !equals(fact, value);
    case 'gt': return isInteger(fact) && fact > value;
    case 'gte': return isInteger(fact) && fact >= value;
    case 'lt': return isInteger(fact) && fact < value;
    case 'lte': return isInteger(fact) && fact <= value;
    case 'in': return value.some(item => sameType(fact, item) && equals(fact, item));
    case 'not_in': return !value.some(item => sameType(fact, item) && equals(fact, item));
    case 'contains_any': {
      if (typeof fact !== 'string') return false;
      const text = normalizedText(fact);
      return value.some(item => text.includes(normalizedText(item)));
    }
    default: throw new Error('Unrecognized operator');
  }
}

export function checkCondition(condition, getFact) {
  if ('all' in condition) return condition.all.every(child => checkCondition(child, getFact));
  if ('any' in condition) return condition.any.some(child => checkCondition(child, getFact));
  if ('not' in condition) return !checkCondition(condition.not, getFact);
  return compare(getFact(condition.fact), condition.op, condition.value);
}

function validateCondition(node, depth = 0) {
  if (!isObject(node) || depth > 8) throw new Error('Invalid condition');
  const keys = Object.keys(node);
  if (keys.length === 1) {
    if (keys[0] === 'not') return validateCondition(node.not, depth + 1);
    if (['all', 'any'].includes(keys[0]) && Array.isArray(node[keys[0]])) {
      return node[keys[0]].forEach(item => validateCondition(item, depth + 1));
    }
  }
  if (keys.some(key => !['fact', 'op', 'value'].includes(key)) ||
      typeof node.fact !== 'string' || !operators.has(node.op) ||
      (!reportedFacts.has(node.fact) && !node.fact.startsWith('unknown.') &&
        !(node.fact.startsWith('event.') && eventFields.has(node.fact.slice(6))))) {
    throw new Error('Invalid condition leaf');
  }
  if (node.op === 'is_missing') return;
  if (['gt', 'gte', 'lt', 'lte'].includes(node.op) ? !isInteger(node.value) :
      ['in', 'not_in', 'contains_any'].includes(node.op) ?
        !Array.isArray(node.value) || node.value.some(value =>
          node.op === 'contains_any' ? typeof value !== 'string' : !scalar(value)) :
        !scalar(node.value) || !Object.hasOwn(node, 'value')) {
    throw new Error('Invalid comparison value');
  }
}

export function validateCompiled(rule) {
  if (!isObject(rule) || !isObject(rule.then) ||
      !decisions.includes(rule.then.decision) || !reasons.includes(rule.then.reason) ||
      typeof rule.stop !== 'boolean' || (rule.then.freeze !== undefined && typeof rule.then.freeze !== 'boolean') ||
      (rule.then.freeze && rule.then.decision !== 'DECLINE')) {
    throw new Error('Invalid rule outcome');
  }
  validateCondition(rule.when);
  return { when: rule.when, then: { ...rule.then, freeze: rule.then.freeze ?? false }, stop: rule.stop };
}

function readNames(node, names) {
  if (node.all || node.any) {
    for (const child of node.all ?? node.any) readNames(child, names);
  } else if (node.not) {
    readNames(node.not, names);
  } else {
    names.add(node.fact);
  }
}

function compareIds(left, right) {
  const a = Array.from(left, character => character.codePointAt(0));
  const b = Array.from(right, character => character.codePointAt(0));
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

export function prepareRules(ruleset, translations = []) {
  const rules = ruleset.rules.filter(rule => rule.enabled).map((rule, index) => ({
    ...rule, ...translations[index],
  })).filter(rule => rule.when).sort((a, b) => a.priority < b.priority ? -1 :
    a.priority > b.priority ? 1 : compareIds(a.id, b.id));
  const names = new Set();
  for (const rule of rules) readNames(rule.when, names);
  return { version: ruleset.version, default: ruleset.default, rules, names };
}

function chooseDecision(matched) {
  return matched.reduce((strongest, rule) =>
    orderedSeverity.indexOf(rule.then.decision) > orderedSeverity.indexOf(strongest) ?
      rule.then.decision : strongest, 'APPROVE');
}

export function evaluateRules(ruleset, event, state, trace) {
  const cache = new Map();
  const getFact = name => {
    if (!cache.has(name)) cache.set(name, factValue(name, event, state));
    return cache.get(name);
  };
  const facts = Object.fromEntries([...ruleset.names].filter(name => reportedFacts.has(name))
    .map(name => [name, getFact(name)]));
  const matched = [];
  for (const rule of ruleset.rules) {
    const hit = checkCondition(rule.when, getFact);
    trace?.push({ id: rule.id, matched: hit, condition: describe(rule.when, getFact), outcome: rule.then, stop: rule.stop });
    if (hit) {
      matched.push(rule);
      if (rule.stop) break;
    }
  }
  const decision = matched.length ? chooseDecision(matched) : ruleset.default.decision;
  const winningRules = matched.filter(rule => rule.then.decision === decision);
  return {
    decision,
    reason_codes: matched.length ? [...new Set(winningRules.map(rule => rule.then.reason))] : [ruleset.default.reason],
    matched_rules: matched.map(rule => rule.id),
    freeze: decision === 'DECLINE' && winningRules.some(rule => rule.then.freeze),
    facts,
  };
}

function describe(node, getFact) {
  if (node.all) return { all: node.all.map(child => describe(child, getFact)) };
  if (node.any) return { any: node.any.map(child => describe(child, getFact)) };
  if (node.not) return { not: describe(node.not, getFact) };
  return { ...node, observed: getFact(node.fact), matched: checkCondition(node, getFact) };
}

export function explain(result) {
  const source = result.matched_rules.length ? ` by ${result.matched_rules.join(', ')}` : '';
  const facts = Object.entries(result.facts ?? {}).map(([name, value]) => `${name}=${stringify(value)}`);
  return `${result.decision}${source} (${result.reason_codes.join(', ')})${facts.length ? `; facts: ${facts.join(', ')}` : ''}.`;
}
