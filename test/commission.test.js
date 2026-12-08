const test = require('node:test');
const assert = require('node:assert');
const C = require('../src/commission');

test('身分別：網投無佣金、保經、公司業代', () => {
  assert.strictEqual(C.agentTypeOf('ec9999', ''), null);
  assert.strictEqual(C.agentTypeOf('EC9999 ', ''), null);
  assert.strictEqual(C.agentTypeOf('', ''), null);
  assert.strictEqual(C.agentTypeOf('BK0001', 'BK0001'), 'B');
  assert.strictEqual(C.agentTypeOf('E00001', ''), 'E');
});

test('佣金計算：未稅保費 × 比率；定額依保費正負', () => {
  assert.deepStrictEqual(C.calcCommission(27345, 0.05, { calc: 'R', rate: 0.15 }), { base: 26042.8571, commit: 3906.4286, commitNt: 3906 });
  assert.deepStrictEqual(C.calcCommission(1448, 0, { calc: 'F', fixed_amt: 250 }), { base: 1448, commit: 250, commitNt: 250 });
  assert.strictEqual(C.calcCommission(-1050, 0.05, { calc: 'R', rate: 0.25 }).commitNt, -250);
  assert.strictEqual(C.calcCommission(-1448, 0, { calc: 'F', fixed_amt: 250 }).commitNt, -250);
  assert.strictEqual(C.calcCommission(0, 0, { calc: 'F', fixed_amt: 250 }).commitNt, 0);
});
