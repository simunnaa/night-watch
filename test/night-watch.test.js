import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { canonical, parse, stringify } from '../src/domain.js';
import { createCompiler } from '../src/compiler.js';
import { compileLocally } from '../src/local-compiler.js';
import { probeGemini } from '../src/gemini.js';
import { factValue, reportedFacts } from '../src/features.js';
import { checkCondition, prepareRules } from '../src/rules.js';
import { buildServer } from '../src/server.js';
import { createDecider } from '../src/sessions.js';
import { openJournal } from '../src/journal.js';

const fixture = parse(readFileSync(new URL('../fixtures/Night_Watch_Night_0.json', import.meta.url), 'utf8'));
const sample = index => structuredClone(fixture.deliveries[index - 1].event);
const rule = (text, { id = 'R-1', priority = 10, enabled = true } = {}) => ({ id, priority, enabled, text });
const ruleSet = (...rules) => ({ version: 'test', default: { decision: 'APPROVE', reason: 'NONE' }, rules });
const hold = rule('If the amount is 1 Taka or more, then hold it for the analysts as mule activity and keep checking the rest.');
const reject = rule("If the amount is 5000 Taka or more, then decline it as card testing, freeze the account, and don't check any further rules.");
const newDecider = () => createDecider({ compiler: createCompiler({ mode: 'local' }) });

function start(session, { balance = 10000, capacity = 2, gap = 30, rules = ruleSet() } = {}) {
  const event = sample(1);
  event.session_id = session;
  event.config.gap_timeout_ms = gap;
  event.config.hold_capacity_per_hour = capacity;
  event.config.accounts[0].balance = balance;
  event.config.accounts.push({ account_id: 'A-200', customer_id: 'C-200', balance: 1000 });
  event.config.rules = rules;
  return event;
}

function transfer(session_id, seq, amount, extras = {}) {
  const ts = '2026-12-10T23:' + String(seq).padStart(2, '0') + ':00+06:00';
  return { ...sample(6), session_id, seq, amount, ts, received_at: ts, ...extras };
}

function verdict(session, seq, ref_seq, verdict) {
  const { session_id, ts, received_at } = transfer(session, seq, 1);
  return { session_id, seq, ts, received_at, type: 'ANALYST_VERDICT', ref_seq, verdict };
}

function update(session, seq, rules) {
  const { session_id, ts, received_at } = transfer(session, seq, 1);
  return { session_id, seq, ts, received_at, type: 'RULES_UPDATE', rules };
}

test('Night 0 over HTTP, including the out-of-order wave and duplicate', async t => {
  const server = buildServer({ compiler: createCompiler({ mode: 'local' }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  for (const invalidJson of ['{', 'null', '[]']) {
    const response = await fetch(base + '/decide', { method: 'POST', body: invalidJson });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'MALFORMED_JSON' });
  }

  async function send(seq) {
    const row = fixture.deliveries[seq - 1];
    const response = await fetch(base + '/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stringify(row.event),
    });
    assert.equal(response.status, row.status);
    assert.deepEqual(await response.json(), row.body);
  }
  await send(1);
  await send(2);
  let fourthCompleted = false;
  const fourth = send(4).then(() => { fourthCompleted = true; });
  await delay(35);
  assert.equal(fourthCompleted, false);
  await Promise.all([send(3), fourth, send(4)]);
  for (const seq of [5, 6, 7, 6]) await send(seq);
});

test('dropped seq, stale arrival, invalid retry and a different payload', async () => {
  const decide = newDecider();
  const s = 'gap';
  assert.equal((await decide(transfer(s, 2, 10))).body.error, 'UNKNOWN_SESSION');
  await decide(start(s));
  assert.deepEqual(await decide(transfer(s, 2, 0)), { status: 400, body: { error: 'INVALID_FIELD' } });
  const future = decide(transfer(s, 3, 500));
  const copy = decide(transfer(s, 3, 500));
  assert.deepEqual(await decide(transfer(s, 3, 501)), { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
  assert.equal((await future).body.balance_after, 9500);
  assert.deepEqual(await copy, await future);
  assert.deepEqual(await decide(transfer(s, 2, 1000)), { status: 409, body: { error: 'STALE_SEQ' } });
  const missing = transfer(s, 4, 2);
  delete missing.counterparty.first_seen;
  assert.equal((await decide(missing)).body.error, 'MISSING_FIELD');
  assert.equal((await decide(transfer(s, 4, 200))).body.balance_after, 9300);
});

test('racing withdrawals are serial and different sessions are independent', async () => {
  const decide = newDecider();
  const s = 'race';
  await Promise.all([decide(start(s)), decide(start('another', { balance: 11000 }))]);
  const requests = Array.from({ length: 30 }, (_, index) => decide(transfer(s, index + 2, 7000)));
  const replies = await Promise.all(requests);
  assert.equal(replies[0].body.decision, 'APPROVE');
  for (const { body } of replies.slice(1)) {
    assert.deepEqual(body.reason_codes, ['INSUFFICIENT_FUNDS']);
    assert.equal(body.balance_after, 3000);
    assert.equal('facts' in body, false);
  }
  assert.equal((await decide(transfer('another', 2, 7000))).body.balance_after, 4000);
});

test('internal holds capture once, FRAUD releases funds, and resolution does not restore capacity', async () => {
  const decide = newDecider();
  const s = 'internal';
  await decide(start(s, { rules: ruleSet(hold) }));
  const recipient = { ...sample(6).customer, id: 'C-200' };
  const internal = { rail: 'INTERNAL', counterparty: { ...sample(6).counterparty, account_id: 'A-200' } };
  const fromRecipient = { customer: recipient, account_id: 'A-200' };
  const first = await decide(transfer(s, 2, 4000, internal));
  assert.equal(first.body.decision, 'HOLD');
  assert.equal(first.body.balance_after, 6000);
  await decide(verdict(s, 3, 2, 'LEGIT'));
  await decide(verdict(s, 4, 2, 'LEGIT'));
  const second = await decide(transfer(s, 5, 2000, internal));
  assert.equal(second.body.balance_after, 4000);
  await decide(verdict(s, 6, 5, 'FRAUD'));

  const third = await decide(transfer(s, 7, 500, internal));
  assert.equal(third.body.decision, 'APPROVE');
  assert.deepEqual(third.body.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
  assert.deepEqual(third.body.matched_rules, ['R-1']);
  assert.equal(third.body.balance_after, 5500);
  const fromPayee = await decide(transfer(s, 8, 1, fromRecipient));
  assert.equal(fromPayee.body.balance_after, 5499);
});

test('a declined transfer marks the payee after a FRAUD verdict, and a frozen account receives credits', async () => {
  const decide = newDecider();
  const s = 'freeze';
  await decide(start(s, { rules: ruleSet(reject) }));
  const frozen = await decide(transfer(s, 2, 5000));
  assert.deepEqual(frozen.body.actions, [{ type: 'FREEZE', account_id: 'A-113' }]);
  await decide(verdict(s, 3, 2, 'FRAUD'));
  const remittance = { ...transfer(s, 4, 2000), type: 'REMITTANCE_IN', source_country: 'Malaysia' };
  assert.equal((await decide(remittance)).body.balance_after, 12000);
  assert.deepEqual((await decide(transfer(s, 5, 1))).body.reason_codes, ['ACCOUNT_FROZEN']);
  const fraudRule = rule('If the payee is confirmed fraud, then decline it as mule activity and keep checking the rest.');
  await decide(update(s, 6, ruleSet(fraudRule)));
  const fromRecipient = { customer: { ...sample(6).customer, id: 'C-200' }, account_id: 'A-200' };
  const fraudHit = await decide(transfer(s, 7, 25, fromRecipient));
  assert.equal(fraudHit.body.decision, 'DECLINE');
  assert.deepEqual(fraudHit.body.facts, { 'counterparty.confirmed_fraud': true });
});

test('failed rule compilations are cached by seq and retain the previous default or live rules', async () => {
  const decide = newDecider();
  const s = 'failed';
  const unsupported = ruleSet(rule('Unsupported text'));
  unsupported.default = { decision: 'HOLD', reason: 'NONE' };
  const starting = start(s, { rules: unsupported });
  const failedResponse = { status: 422, body: { error: 'COMPILATION_FAILED' } };
  assert.deepEqual(await decide(starting), failedResponse);
  assert.deepEqual(await decide(starting), failedResponse);
  assert.equal((await decide(transfer(s, 2, 10))).body.decision, 'HOLD');
  assert.equal((await decide(update(s, 3, ruleSet(reject)))).body.decision, 'ACK');
  assert.deepEqual(await decide(update(s, 4, unsupported)), failedResponse);
  assert.equal((await decide(transfer(s, 5, 7000))).body.decision, 'DECLINE');
});

test('facts have inclusive windows, use all decisions, and handle missing keys', () => {
  const event = transfer('features', 50, 20);
  const history = [
    transfer('features', 19, 30),
    transfer('features', 20, 100),
    transfer('features', 49, 200, { memo: null, decision: 'DECLINE' }),
  ];
  const state = { history, fraudPayees: new Set() };
  assert.equal(factValue('f.out_sum_30m', event, state), 300);
  assert.equal(factValue('f.out_sum_30m_inc', event, state), 320);
  assert.equal(factValue('f.last_memo', event, state), null);
  assert.equal(factValue('f.card_max_120m', event, state), null);
  assert.equal(factValue('f.senders_15m', event, state), 1);
  assert.equal(factValue('f.out_count_12m', event, state), null);
  assert.equal(factValue('counterparty.is_new', event, state), true);
});

test('condition types, missing semantics, Unicode, and big integers', async () => {
  const condition = (op, value) => ({ fact: 'x', op, value });
  assert.equal(checkCondition(condition('neq', 1), () => null), false);
  assert.equal(checkCondition({ not: condition('not_in', []) }, () => null), true);
  assert.equal(checkCondition(condition('eq', 1), () => true), false);
  assert.equal(checkCondition(condition('contains_any', ['café']), () => 'CAFE\u0301 বাংলাদেশ'), true);
  assert.equal(checkCondition(condition('eq', 9007199254741007n), () => 9007199254741007n), true);
  assert.equal(parse(stringify({ amount: 9007199254741007n })).amount, 9007199254741007n);

  const decide = newDecider();
  await decide(start('large', { balance: 9007199254741007n }));
  assert.equal((await decide(transfer('large', 2, 9007199254741000n))).body.balance_after, 7);
});

test('all documented feature variants are registered', () => {
  const reference = readFileSync(new URL('../src/keyword-reference.txt', import.meta.url), 'utf8');
  const all = [...reference.matchAll(/^\s+(f\.[a-z0-9_]+(?:\{N\}m)?)(?=\s{2,})/gm)].map(match => match[1]);
  const variants = {
    'f.failed_logins_{N}m': [20, 30, 45, 60],
    'f.out_count_{N}m': [10, 15, 20, 25, 30],
    'f.out_sum_{N}m': [15, 30, 60, 90],
  };
  const expected = new Set(all.flatMap(keyword => !keyword.includes('{N}') ? [keyword] :
    variants[keyword].map(width => keyword.replace('{N}', width))));
  assert.deepEqual(new Set([...reportedFacts].filter(keyword => keyword.startsWith('f.'))), expected);
});

test('disabled rules are skipped; stops do not suppress facts from later enabled rules', async () => {
  const rules = ruleSet(reject, rule('Unsupported text', { id: 'R-2', enabled: false }),
    rule('If the available balance is at least 1 Taka, then approve it with no fraud reason and keep checking the rest.',
      { id: 'R-3', priority: 20 }));
  const compiler = createCompiler({ mode: 'local' });
  assert.equal((await compiler(rules)).rules.length, 2);
  const decide = newDecider();
  await decide(start('stop', { rules }));
  const hit = (await decide(transfer('stop', 2, 6000))).body;
  assert.deepEqual(hit.matched_rules, ['R-1']);
  assert.deepEqual(hit.facts, { 'account.balance': 10000 });
});

test('only winning rules contribute reasons, with all matches preserved in evaluation order', async () => {
  const decide = newDecider();
  const first = rule('If the amount is 1 Taka or more, then hold it as a social engineering scam and keep checking the rest.', { id: 'R-A' });
  const winning = rule('If the amount is 1 Taka or more, then decline it as mule activity and keep checking the rest.', { id: 'R-M' });
  const later = { ...reject, id: 'R-Z' };
  const skipped = { ...hold, id: 'R-ZZ' };
  const approved = rule('If the amount is 1 Taka or more, then approve it with no fraud reason and keep checking the rest.', { id: 'R-B' });
  await decide(start('multiple', { rules: ruleSet(skipped, later, approved, first, winning) }));
  const hit = (await decide(transfer('multiple', 2, 9000))).body;
  assert.equal(hit.decision, 'DECLINE');
  assert.deepEqual(hit.reason_codes, ['MULE_ACTIVITY', 'CARD_TESTING']);
  assert.deepEqual(hit.matched_rules, ['R-A', 'R-B', 'R-M', 'R-Z']);
});

test('local compiler preserves quoted multilingual text', () => {
  const { when } = compileLocally(
    'If the memo contains any of these, ignoring case: "AB’C", "মোবাইল, টাকা", then hold it as mule activity and keep checking the rest.');
  assert.deepEqual(when, { fact: 'event.memo', op: 'contains_any', value: ['AB’C', 'মোবাইল, টাকা'] });
});

test('Gemini batches rule text, validates JSON, and shares in-flight work and cached translations', async () => {
  const translated = {
    when: { fact: 'event.amount', op: 'gte', value: 100 },
    then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' },
    stop: false,
  };
  let calls = 0;
  const compiler = createCompiler({ apiKey: 'fake', model: 'fake', mode: 'auto', fetch: async (url, request) => {
    calls++;
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/fake:generateContent');
    assert.equal(request.headers['x-goog-api-key'], 'fake');
    const result = parse(request.body);
    assert.equal(result.generationConfig.responseMimeType, 'application/json');
    assert.equal(result.generationConfig.responseJsonSchema.properties.rules.type, 'array');
    assert.deepEqual(parse(result.contents[0].parts[0].text), ['Replace this sentence with a test AST']);
    await delay(5);
    return geminiResult([translated]);
  } });
  const rules = ruleSet(rule('Replace this sentence with a test AST'));
  const [first, second] = await Promise.all([compiler(rules), compiler(rules)]);
  assert.deepEqual(first.rules, second.rules);
  assert.equal(first.rules[0].then.freeze, false);
  await compiler(rules);
  assert.equal(calls, 1);
  const initial = prepareRules(rules);
  assert.equal(initial.default.decision, 'APPROVE');
});


function conditionInstructions(node) {
  if ('not' in node) return [...conditionInstructions(node.not), { kind: 'not' }];
  for (const kind of ['all', 'any']) {
    if (kind in node) return [...node[kind].flatMap(conditionInstructions), { kind, arity: node[kind].length }];
  }
  return [{ kind: 'compare', ...node }];
}

function geminiResult(compiled) {
  return geminiReply(compiled.map(({ when, ...rule }) => ({
    ...rule, condition: conditionInstructions(when),
  })));
}

function geminiReply(rules) {
  return new Response(stringify({
    candidates: [{ finishReason: 'STOP', content: { parts: [
      { text: 'Internal notes', thought: true },
      { text: stringify({ rules }) },
    ] } }],
  }));
}

function temporaryDatabase(t) {
  const folder = mkdtempSync(join(tmpdir(), 'night-watch-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, 'db.sqlite');
}

test('SQLite restart retains receipts, skipped slots, open holds, and the live compiled rules', async t => {
  const dbPath = temporaryDatabase(t);
  const s = 'restart';
  let decide = createDecider({ dbPath, compiler: createCompiler({ mode: 'local' }) });
  await decide(start(s, { rules: ruleSet(hold) }));
  const internal = { rail: 'INTERNAL', counterparty: { ...sample(6).counterparty, account_id: 'A-200' } };
  const first = await decide(transfer(s, 2, 3500, internal));
  assert.equal(first.body.decision, 'HOLD');
  await decide(update(s, 4, ruleSet(reject)));
  decide.close();

  let remoteCalls = 0;
  decide = createDecider({ dbPath, compiler: () => { remoteCalls++; throw new Error('Unexpected compile'); } });
  try {
    assert.deepEqual(await decide(transfer(s, 2, 3500, internal)), first);
    assert.deepEqual(await decide(transfer(s, 2, 3600, internal)), { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    assert.deepEqual(await decide(transfer(s, 3, 500)), { status: 409, body: { error: 'STALE_SEQ' } });
    await decide(verdict(s, 5, 2, 'LEGIT'));

    const payeeCustomer = { ...sample(6).customer, id: 'C-200' };
    const payee = await decide(transfer(s, 6, 2500, { customer: payeeCustomer, account_id: 'A-200' }));
    assert.equal(payee.body.balance_after, 2000);
    const frozen = await decide(transfer(s, 7, 5000));
    assert.equal(frozen.body.decision, 'DECLINE');
    assert.equal(frozen.body.balance_after, 6500);
    assert.deepEqual((await decide(transfer(s, 8, 1))).body.reason_codes, ['ACCOUNT_FROZEN']);
    assert.equal(remoteCalls, 0);
  } finally {
    decide.close();
  }

  decide = createDecider({ dbPath });
  try {
    assert.deepEqual((await decide(transfer(s, 9, 100))).body.reason_codes, ['ACCOUNT_FROZEN']);
  } finally {
    decide.close();
  }
});

test('failed SESSION_START remains replayable with its opening accounts and default after restart', async t => {
  const dbPath = temporaryDatabase(t);
  const s = 'failed-restart';
  const rules = ruleSet(rule('Unrecognized wording.'));
  rules.default = { decision: 'HOLD', reason: 'NONE' };
  const initial = start(s, { rules });
  let decide = createDecider({ dbPath, compiler: createCompiler({ mode: 'local' }) });
  const failed = await decide(initial);
  assert.equal(failed.status, 422);
  decide.close();

  decide = createDecider({ dbPath, compiler: () => { throw new Error('Unexpected compile'); } });
  try {
    assert.deepEqual(await decide(initial), failed);
    const result = await decide(transfer(s, 2, 4000));
    assert.equal(result.body.decision, 'HOLD');
    assert.equal(result.body.balance_after, 6000);
  } finally {
    decide.close();
  }
});

test('restarts preserve large integer balances and the original committed response', async t => {
  const dbPath = temporaryDatabase(t);
  const s = 'big-restart';
  const amount = 9_007_199_254_741_002n;
  const first = transfer(s, 2, 5);
  let decide = createDecider({ dbPath });
  await decide(start(s, { balance: amount }));
  const response = await decide(first);
  assert.equal(response.body.balance_after, amount - 5n);
  decide.close();

  decide = createDecider({ dbPath });
  try {
    assert.deepEqual(await decide(first), response);
    assert.equal((await decide(transfer(s, 3, 2))).body.balance_after, amount - 7n);
  } finally {
    decide.close();
  }
});

test('a failed database write drops speculative state and the request can be safely retried', async () => {
  const journal = openJournal();
  const originalCommit = journal.commit;
  let failNextWrite = true;
  journal.commit = (...args) => {
    if (args[0].seq === 2 && failNextWrite) {
      failNextWrite = false;
      throw new Error('Injected write failure');
    }
    originalCommit(...args);
  };
  const errors = [];
  const decide = createDecider({ journal, onError: error => errors.push(error.message) });
  try {
    await decide(start('failed-write'));
    const payment = transfer('failed-write', 2, 7000);
    assert.deepEqual(await decide(payment), { status: 503, body: { error: 'SESSION_UNAVAILABLE' } });
    assert.deepEqual(errors, ['Injected write failure']);
    assert.equal((await decide(payment)).body.balance_after, 3000);
  } finally {
    decide.close();
  }
});

test('an expired rule update has no effect on an event that reaches the ledger afterward', async () => {
  const local = createCompiler({ mode: 'local' });
  const decide = createDecider({
    requestBudgetMs: 35,
    compiler: async rules => {
      if (rules.version === 'slow') await delay(60);
      return local(rules);
    },
  });
  try {
    await decide(start('deadline', { gap: 5 }));
    const rules = { ...ruleSet(hold), version: 'slow' };
    assert.deepEqual(await decide(update('deadline', 2, rules)),
      { status: 503, body: { error: 'DECISION_TIMEOUT' } });
    const payment = await decide(transfer('deadline', 3, 7000));
    assert.equal(payment.body.decision, 'APPROVE');
    assert.equal(payment.body.balance_after, 3000);
  } finally {
    decide.close();
  }
});

test('auto mode falls back for an unavailable Gemini response and retries on the next compilation', async () => {
  const fallback = ruleSet(hold);
  let calls = 0;
  let warnings = 0;
  const compile = createCompiler({
    apiKey: 'fake',
    onFallback: () => warnings++,
    fetch: async () => {
      if (++calls <= 2) return new Response('', { status: 503 });
      return geminiResult([compileLocally(hold.text)]);
    },
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal((await compile(fallback)).rules[0].then.decision, 'HOLD');
  }
  assert.equal(calls, 3);
  assert.equal(warnings, 1);
});

test('strict Gemini mode rejects blank, truncated, and invalid rule trees', async () => {
  const responses = [
    { promptFeedback: { blockReason: 'SAFETY' } },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '    ' }] } }] },
    { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{}' }] } }] },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'invalid JSON' }] } }] },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: stringify({ rules: [{
      condition: [{ kind: 'compare', fact: 'f.out_count_12m', op: 'eq', value: 1 }],
      then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' },
      stop: false,
    }] }) }] } }] },
  ];
  const compile = createCompiler({
    mode: 'gemini', apiKey: 'fake',
    fetch: async () => new Response(stringify(responses.shift())),
  });
  for (const reason of [/SAFETY/, /empty/, /MAX_TOKENS/, /invalid JSON/, /Invalid condition/]) {
    await assert.rejects(() => compile(ruleSet(hold)), reason);
  }
});


test('Night 0 HTTP replay uses strict Gemini for both rule changes and keeps customer data out of the prompt', async t => {
  const remoteBatches = [];
  const compiler = createCompiler({
    mode: 'gemini',
    apiKey: 'fixture-key',
    fetch: async (url, request) => {
      assert.match(url, /models\/gemini-3\.1-flash-lite:generateContent$/);
      assert.equal(url.includes('fixture-key'), false);
      const body = parse(request.body);
      assert.equal(request.headers['x-goog-api-key'], 'fixture-key');
      assert.equal(request.body.includes('S-014'), false);
      const texts = parse(body.contents[0].parts[0].text);
      remoteBatches.push(texts);
      return geminiResult(texts.map(compileLocally));
    },
  });
  const server = buildServer({ compiler });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  async function send(seq) {
    const row = fixture.deliveries[seq - 1];
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stringify(row.event),
    });
    assert.equal(response.status, row.status);
    assert.deepEqual(await response.json(), row.body);
  }

  await send(1);
  await send(2);
  const later = send(4);
  await send(3);
  await later;
  for (const seq of [5, 6, 7, 1]) await send(seq);

  assert.deepEqual(remoteBatches, [
    fixture.deliveries[0].event.config.rules.rules.map(rule => rule.text),
    fixture.deliveries[4].event.rules.rules.map(rule => rule.text),
  ]);
});

test('Gemini timeout uses the local rules in auto mode', async () => {
  const compile = createCompiler({
    mode: 'auto',
    apiKey: 'fake',
    timeout: 10,
    onFallback: () => {},
    fetch: async (url, { signal }) => delay(80, undefined, { signal }),
  });
  assert.equal((await compile(ruleSet(hold))).rules[0].then.decision, 'HOLD');
});


test('strict Gemini retries one HTTP 503 within its original deadline', async () => {
  const signals = [];
  const compile = createCompiler({
    mode: 'gemini',
    apiKey: 'fake',
    fetch: async (url, request) => {
      const sent = parse(request.body);
      assert.equal('candidateCount' in sent.generationConfig, false);
      signals.push(request.signal);
      if (signals.length === 1) return new Response('', { status: 503 });
      assert.equal(request.signal, signals[0]);
      return geminiResult([compileLocally(hold.text)]);
    },
  });
  assert.equal((await compile(ruleSet(hold))).rules[0].then.decision, 'HOLD');
  assert.equal(signals.length, 2);
});


test('Gemini connectivity probe sends a short plain-text request and validates the response', async () => {
  await probeGemini({
    apiKey: 'fake', model: 'gemini-3.1-flash-lite', timeout: 30_000,
    invoke: async (url, request) => {
      assert.match(url, /gemini-3\.1-flash-lite:generateContent$/);
      assert.equal(request.headers['x-goog-api-key'], 'fake');
      assert.deepEqual(parse(request.body), {
        contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
      });
      return new Response(stringify({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'OK' }] } }],
      }));
    },
  });
});


test('strict Gemini identifies an unconditional translation of the Night 0 freeze rule', async () => {
  const rules = fixture.deliveries[4].event.rules;
  const translations = rules.rules.map(rule => compileLocally(rule.text));
  translations[0].when = { all: [] };
  const compiler = createCompiler({
    mode: 'gemini', apiKey: 'fake',
    fetch: async () => geminiResult(translations),
  });
  await assert.rejects(() => compiler(rules), /Gemini and the local parser disagree on rule R-ATO-02/);
});

test('auto mode uses the verified Night 0 conditions when Gemini makes the freeze unconditional', async () => {
  const warnings = [];
  const compiler = createCompiler({
    mode: 'auto', apiKey: 'fake',
    onFallback: error => warnings.push(error.message),
    fetch: async (url, request) => {
      const texts = parse(parse(request.body).contents[0].parts[0].text);
      const translations = texts.map(compileLocally);
      if (translations.length > 1) translations[0].when = { all: [] };
      return geminiResult(translations);
    },
  });
  const decide = createDecider({ compiler });
  try {
    for (const row of fixture.deliveries) {
      assert.deepEqual(await decide(row.event), { status: row.status, body: row.body });
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /R-ATO-02/);
  } finally {
    decide.close();
  }
});

test('Gemini rejects condition groups that consume more children than provided', async () => {
  const compiler = createCompiler({
    mode: 'gemini', apiKey: 'fake',
    fetch: async () => geminiReply([{
      condition: [{ kind: 'all', arity: 2 }],
      then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
      stop: true,
    }]),
  });
  await assert.rejects(() => compiler(ruleSet(reject)), /Invalid condition group/);
});

test('strict Gemini accepts comparisons in a different order and nested groups of the same kind', async () => {
  const rules = fixture.deliveries[4].event.rules;
  const translations = rules.rules.map(rule => compileLocally(rule.text));
  const [first, second, third] = translations[0].when.all;
  translations[0].when = { all: [third, { all: [second, first] }] };
  const compiler = createCompiler({
    mode: 'gemini', apiKey: 'fake',
    fetch: async () => geminiResult(translations),
  });
  assert.equal((await compiler(rules)).rules.length, 2);
});


test('a duplicate can change received_at while buffered, after commit, and after restart', async t => {
  const dbPath = temporaryDatabase(t);
  const session = 'received-at';
  let decide = createDecider({ dbPath });
  await decide(start(session, { gap: 100 }));
  const payment = transfer(session, 3, 500);
  const first = decide(payment);
  const pendingCopy = decide({ ...payment, received_at: '2026-12-10T23:03:10+06:00' });
  await decide(transfer(session, 2, 250));
  const committed = await first;
  assert.equal(committed.body.balance_after, 9250);
  assert.deepEqual(await pendingCopy, committed);
  assert.deepEqual(await decide({ ...payment, received_at: '2026-12-10T23:04:00+06:00' }), committed);
  decide.close();

  decide = createDecider({ dbPath });
  try {
    assert.deepEqual(await decide({ ...payment, received_at: '2026-12-10T23:05:00+06:00' }), committed);
    const changed = { ...payment, received_at: '2026-12-10T23:05:00+06:00', amount: 501 };
    assert.deepEqual(await decide(changed), { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
  } finally {
    decide.close();
  }
});

test('existing SQLite receipts migrate without changing the original response', async t => {
  const dbPath = temporaryDatabase(t);
  const payment = transfer('migrate', 2, 600);
  const originalStart = start('migrate');
  let decide = createDecider({ dbPath });
  const originalAck = await decide(originalStart);
  const original = await decide(payment);
  decide.close();

  // Recreate a version-1 journal's metadata and fingerprints from its original request JSON.
  const legacy = new DatabaseSync(dbPath);
  legacy.exec("ALTER TABLE sessions ADD COLUMN policy TEXT NOT NULL DEFAULT 'severity'; PRAGMA user_version = 1;");
  const records = legacy.prepare('SELECT session_id, seq, request_json FROM events').all();
  const updateHash = legacy.prepare('UPDATE events SET fingerprint = ? WHERE session_id = ? AND seq = ?');
  for (const row of records) {
    const oldHash = createHash('sha256').update(stringify(canonical(parse(row.request_json)))).digest('hex');
    updateHash.run(oldHash, row.session_id, row.seq);
  }
  legacy.close();

  decide = createDecider({ dbPath });
  try {
    assert.deepEqual(await decide({ ...originalStart, received_at: '2026-12-10T22:30:05+06:00' }), originalAck);
    assert.deepEqual(await decide({ ...payment, received_at: '2026-12-10T23:10:00+06:00' }), original);
    assert.equal((await decide(transfer('migrate', 3, 100))).body.balance_after, 9300);
  } finally {
    decide.close();
  }
});

test('hybrid mode compiles Night 0 without waiting for Gemini', async () => {
  let calls = 0;
  const compiler = createCompiler({
    mode: 'hybrid', apiKey: 'fake',
    fetch: async () => { calls++; throw new Error('Gemini is unavailable'); },
  });
  const decide = createDecider({ compiler });
  try {
    for (const row of fixture.deliveries) {
      assert.deepEqual(await decide(row.event), { status: row.status, body: row.body });
    }
    assert.equal(calls, 0);
  } finally {
    decide.close();
  }
});

test('hybrid mode sends only unresolved rules to Gemini and preserves original rule order', async () => {
  const unresolved = rule('Unrecognized text', { id: 'R-2', priority: 10 });
  const compiler = createCompiler({
    mode: 'hybrid', apiKey: 'fake',
    fetch: async (url, request) => {
      const body = parse(request.body);
      assert.deepEqual(parse(body.contents[0].parts[0].text), [unresolved.text]);
      return geminiResult([compileLocally(reject.text)]);
    },
  });
  const result = await compiler(ruleSet(hold, unresolved));
  assert.deepEqual(result.rules.map(rule => [rule.id, rule.then.decision]), [
    ['R-1', 'HOLD'], ['R-2', 'DECLINE'],
  ]);
});
