import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parse, stringify } from '../src/domain.js';

const args = process.argv.slice(2);
const file = args[0] ?? new URL('../fixtures/Night_Watch_Night_0.json', import.meta.url);
const base = (args[1] ?? process.env.NIGHT_WATCH_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const sample = parse(readFileSync(file, 'utf8'));
const prefix = 'replay-' + randomUUID();
const deliveries = sample.deliveries;
const waves = new Map();
let checks = 0;
let failures = 0;

async function send(row) {
  const event = { ...row.event, session_id: prefix + '-' + row.event.session_id };
  console.log('Sending seq ' + event.seq + ' · ' + event.type);
  try {
    const response = await fetch(base + '/decide', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: stringify(event), signal: AbortSignal.timeout(8000),
    });
    const body = parse(await response.text());
    const expected = { ...row.body };
    if ('explanation' in expected && typeof body.explanation === 'string' && body.explanation.trim()) {
      body.explanation = expected.explanation;
    }
    assert.equal(response.status, row.status, 'HTTP status');
    for (const [field, value] of Object.entries(expected)) {
      assert.deepEqual(body[field], value, field);
    }
    console.log('PASS seq ' + event.seq + ' · ' + (body.decision ?? body.error));
  } catch (error) {
    failures++;
    console.error('FAIL seq ' + event.seq + ' · ' + (error.actual === undefined ? error.message :
      error.message.split('\n')[0] + ' · expected ' + stringify(error.expected) + ', got ' + stringify(error.actual)));
  }
  checks++;
}

for (const row of deliveries) {
  if (row.wave === 'seq') {
    await send(row);
    continue;
  }
  if (waves.has(row.block)) continue;
  const wave = sample.waves[row.block];
  if (!wave?.order) throw new Error('Missing delivery order for block ' + row.block);
  const block = deliveries.filter(candidate => candidate.block === row.block && candidate.wave !== 'seq');
  const pending = [];
  for (const seq of wave.order) {
    const index = block.findIndex(candidate => candidate.event.seq === seq);
    if (index < 0) throw new Error('Missing fixture event for seq ' + seq);
    pending.push(send(block.splice(index, 1)[0]));
    await delay(20);
  }
  await Promise.all(pending);
  waves.set(row.block, true);
}

console.log((checks - failures) + '/' + checks + ' responses match');
if (failures) process.exitCode = 1;
