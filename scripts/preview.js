import { readFileSync } from 'node:fs';
import { createCompiler } from '../src/compiler.js';
import { parse, stringify } from '../src/domain.js';
import { createLedger, processEvent } from '../src/ledger.js';

const labels = { APPROVE: 'Payment sent', HOLD: 'Funds reserved for review', DECLINE: 'Payment declined' };
const fixture = parse(readFileSync(new URL('../fixtures/Night_Watch_Night_0.json', import.meta.url), 'utf8'));
const [, , input] = process.argv;
const threshold = input === undefined ? 3 : Number(input);
if (!Number.isSafeInteger(threshold) || threshold < 0) throw new Error('Pass a nonnegative integer threshold');

const events = fixture.deliveries.map(row => row.event).sort((a, b) => a.seq - b.seq);
const [start] = events;
const update = events.find(event => event.type === 'RULES_UPDATE');
const payment = events.find(event => event.type === 'TRANSFER');
const compile = createCompiler();
const original = await compile(start.config.rules);
const proposed = await compile(update.rules);
const editedRules = structuredClone(update.rules);
editedRules.rules[1].text = editedRules.rules[1].text.replace('2 or more times', threshold + ' or more times');
const edited = await compile(editedRules);
const state = createLedger(start.config);
for (const event of events.filter(event => event.seq < payment.seq)) processEvent(state, event, original);

const scenarios = [['Before update', original], ['After update', proposed], ['Edited threshold', edited]];
const report = scenarios.map(([scenario, rules]) => {
  const trace = [];
  const result = processEvent(structuredClone(state), payment, rules, trace);
  return { scenario, rules: rules.version, result, trace };
});

console.log('Rule Change Preview · Night 0 · transfer of 15,000 Taka\n');
console.table(report.map(({ scenario, rules, result }) => ({
  scenario, rules, decision: result.decision, effect: labels[result.decision], available: String(result.balance_after),
})));
console.log('Edited rule\n' + editedRules.rules[1].text + '\n');
for (const { scenario, trace } of report) {
  const loginRule = trace.find(rule => rule.id === editedRules.rules[1].id);
  if (!loginRule) continue;
  const loginCheck = loginRule.condition.all?.find(leaf => leaf.fact === 'f.failed_logins_45m');
  if (loginCheck) console.log(scenario + ' · failed logins ' + stringify(loginCheck.observed) +
    ' observed, ' + stringify(loginCheck.value) + ' required · matched ' + loginRule.matched);
}
console.log('\nLive balance after all previews · ' + String(state.accounts.get(payment.account_id).balance) + ' Taka');
