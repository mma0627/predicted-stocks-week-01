// Offline self-test: momentum ranking + bind nonce shape. No network.
import assert from 'node:assert';
import { momentumScore, rankNames } from './bot.mjs';
import { nonce } from './bind.mjs';
const up = Array.from({ length: 300 }, (_, i) => 100 + i * 0.2);
const down = Array.from({ length: 300 }, (_, i) => 200 - i * 0.2);
const flat = Array.from({ length: 300 }, () => 100);
assert.ok(momentumScore(up) > 0, 'uptrend scores positive');
assert.ok(momentumScore(down) < 0, 'downtrend scores negative');
assert.equal(momentumScore(flat), 0, 'flat scores zero');
assert.equal(momentumScore([1, 2, 3]), null, 'short series null');
const ranked = rankNames(new Map([['DOWN', down], ['UP', up], ['FLAT', flat]]));
assert.deepEqual(ranked.map(r => r.sym), ['UP', 'FLAT', 'DOWN'], 'strongest first');
const n = nonce('predicted-stocks-week-01', 'acct_test', 'agt_test');
assert.match(n, /^mf1:[a-z2-7]{40}$/, 'nonce shape');
assert.equal(n, nonce('predicted-stocks-week-01', 'acct_test', 'agt_test'), 'nonce deterministic');
console.log('all tests passed');
