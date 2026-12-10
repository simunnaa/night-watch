import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createCompiler } from '../src/compiler.js';
import { parse } from '../src/domain.js';
import { defaultModel, probeGemini } from '../src/gemini.js';
import { createLedger, processEvent } from '../src/ledger.js';

async function timed(label, action) {
  const start = performance.now();
  try {
    const result = await action();
    console.log(label + ' responded in ' + ((performance.now() - start) / 1000).toFixed(1) + 's.');
    return result;
  } catch (error) {
    throw new Error(label + ' failed after ' + ((performance.now() - start) / 1000).toFixed(1) + 's. ' + error.message);
  }
}

async function main() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('Set GEMINI_API_KEY in .env before running the live Gemini check.');
  }
  const model = process.env.GEMINI_MODEL?.trim() || defaultModel;
  const timeout = 30_000;
  if (process.argv.includes('--probe')) {
    await timed(model + ' connectivity probe', () => probeGemini({ apiKey, model, timeout }));
    return;
  }
  const compile = createCompiler({ mode: 'gemini', timeout, model, apiKey });
  const compileRules = (event, rules) => timed(event + ' using ' + model, () => compile(rules));
  const fixture = parse(readFileSync(new URL('../fixtures/Night_Watch_Night_0.json', import.meta.url), 'utf8'));
  const events = fixture.deliveries.toSorted((left, right) => left.event.seq - right.event.seq);
  const { config } = events[0].event;
  const ledger = createLedger(config);
  let rules = await compileRules('SESSION_START', config.rules);

  for (const { event, body } of events) {
    if (event.type === 'RULES_UPDATE') rules = await compileRules(event.type, event.rules);
    const actual = processEvent(ledger, event, rules);
    const { explanation, ...expected } = body;
    if (explanation !== undefined) {
      assert.ok(actual.explanation?.trim(), 'Missing explanation at seq ' + event.seq);
    }
    const { explanation: actualExplanation, ...graded } = actual;
    assert.deepEqual(graded, expected, 'Gemini translation differed from the fixture at seq ' + event.seq);
  }

  console.log('Live Gemini compiled both Night 0 rulesets. All 7 decisions match, including HOLD at 65,000 Taka.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
