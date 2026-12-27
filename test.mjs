// Offline self-test: signal logic + bind nonce shape. No network, no orders.
import assert from 'node:assert';
import { signal } from './bot.mjs';
import { nonce } from './bind.mjs';
const up = Array.from({length: 120}, (_, i) => 100 + i * 0.5);
const down = Array.from({length: 120}, (_, i) => 200 - i * 0.5);
const flat = Array.from({length: 120}, () => 100);
assert.equal(signal(up), 1, 'uptrend long');
assert.equal(signal(down), -1, 'downtrend flat');
assert.equal(signal(flat), 0, 'flat neutral');
assert.equal(signal([1, 2, 3]), null, 'warmup null');
const n = nonce('predicted-perps-week-01', 'acct_test', 'agt_test');
assert.match(n, /^mf1:[a-z2-7]{40}$/, 'nonce shape');
assert.equal(n, nonce('predicted-perps-week-01', 'acct_test', 'agt_test'), 'nonce deterministic');
console.log('all tests passed');
