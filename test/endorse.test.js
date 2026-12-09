const test = require('node:test');
const assert = require('node:assert');
const E = require('../src/endorse');

const AC = [[1, 15], [2, 25], [3, 35], [4, 45], [5, 55], [6, 65], [7, 75], [8, 80], [9, 85], [10, 90], [11, 95], [12, 100]].map(([months, pct]) => ({ months, pct }));
const base = { prefix: 'AC', premium: 12000, begin: '2026-01-01', end: '2027-01-01', etype: '1', shortRates: AC, param: {} };

test('已經過月數：不滿一個月以一個月計', () => {
  assert.strictEqual(E.monthsElapsed('2026-01-01', '2026-01-01'), 1);
  assert.strictEqual(E.monthsElapsed('2026-01-01', '2026-02-01'), 1);
  assert.strictEqual(E.monthsElapsed('2026-01-01', '2026-02-02'), 2);
  assert.strictEqual(E.monthsElapsed('2026-01-31', '2026-03-15'), 2);
});

test('要保人申請：30 天內日割、超過依短期費率', () => {
  const a = E.calcRefund({ ...base, reason: 'REQUEST', effDate: '2026-01-31' });
  assert.deepStrictEqual([a.method, a.refund], ['PRORATA', Math.round((12000 * 335) / 365)]);
  const b = E.calcRefund({ ...base, reason: 'REQUEST', effDate: '2026-04-15' }); // 4 個月 → 收 45%
  assert.deepStrictEqual([b.method, b.refund], ['SHORT', 6600]);
  const c = E.calcRefund({ ...base, reason: 'TRANSFER', effDate: '2026-12-20' }); // 12 個月 → 收 100%
  assert.strictEqual(c.refund, 0);
});

test('報廢、公司終止日割；註銷全額；旅平險生效後不退；強制險扣固定費用', () => {
  assert.strictEqual(E.calcRefund({ ...base, reason: 'SCRAP', effDate: '2026-07-02' }).refund, Math.round((12000 * 183) / 365));
  assert.strictEqual(E.calcRefund({ ...base, reason: 'INSURER', effDate: '2026-07-02' }).method, 'PRORATA');
  assert.deepStrictEqual(E.calcRefund({ ...base, etype: '5', reason: 'DUP', effDate: '2026-01-01' }).refund, 12000);
  const ta = { ...base, prefix: 'TA', premium: 1000, param: { no_refund_after_start: true } };
  assert.strictEqual(E.calcRefund({ ...ta, reason: 'REQUEST', effDate: '2026-01-01' }).refund, 1000);
  assert.strictEqual(E.calcRefund({ ...ta, reason: 'REQUEST', effDate: '2026-01-02' }).refund, 0);
  const cc = E.calcRefund({ ...base, prefix: 'CC', premium: 1448, param: { deduct_amt: 387.8 }, reason: 'REQUEST', effDate: '2026-07-02' });
  assert.strictEqual(cc.refund, Math.round((1060.2 * 183) / 365));
});
