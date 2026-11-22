const test = require('node:test');
const assert = require('node:assert');
process.env.AUTH_SECRET = 'test-secret';
const A = require('../src/auth');

test('驗證碼：正確答案通過、錯誤答案與竄改憑證不通過', () => {
  const { token, image } = A.newCaptcha();
  assert.match(image, /^data:image\/svg\+xml;base64,/);
  assert.doesNotMatch(Buffer.from(image.split(',')[1], 'base64').toString(), /<text/); // 圖片內沒有數字文字
  const p = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
  const crypto = require('crypto');
  let answer;
  for (let i = 0; i < 10000 && !answer; i++) {
    const a = String(i).padStart(4, '0');
    if (crypto.createHmac('sha256', 'test-secret').update(`CAP:${p.n}:${a}`).digest('base64url') === p.h) answer = a;
  }
  assert.ok(A.checkCaptcha(token, answer));
  assert.ok(!A.checkCaptcha(token, answer === '0000' ? '0001' : '0000'));
  assert.ok(!A.checkCaptcha((token[0] === 'e' ? 'f' : 'e') + token.slice(1), answer)); // 竄改憑證內容
});

test('登入 Cookie 與跨系統憑證不可互用、可辨識業代', () => {
  const cookie = A.sessionCookie({ user_type: 'B', user_code: 'B00001', user_name: '測試' }, { host: 'x.vercel.app' });
  assert.match(cookie, /HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
  const u = A.currentUser({ cookie: cookie.split(';')[0] });
  assert.deepStrictEqual([u.t, u.c], ['B', 'B00001']);
  const sso = A.ssoToken(u);
  assert.strictEqual(A.currentUser({ cookie: 'bsk_sess=' + sso }), null);  // sso 憑證不能當登入 Cookie
  assert.deepStrictEqual(A.officerOf(A.verifySso(sso)), { iofficer: 'B00001', ibroker: 'B00001' });
  assert.deepStrictEqual(A.officerOf({ t: 'E', c: 'E00001' }), { iofficer: 'E00001', ibroker: '' });
  assert.deepStrictEqual(A.officerOf({ t: 'C', c: 'A1' }), { iofficer: 'ec9999', ibroker: '' });
  assert.deepStrictEqual(A.officerOf(A.verifySso('forged.token')), { iofficer: 'ec9999', ibroker: '' });
});
