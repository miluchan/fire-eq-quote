/**
 * 產險系統登入：帳號表、驗證碼、登入 Cookie、跨系統代碼憑證
 *
 * 身份別  E 公司業代（6 碼代號＋8 碼密碼，需先建檔）
 *         B 保經業代（6 碼代號＋8 碼密碼，需先建檔）
 *         C 網投客戶（代號＝身分證前 2 碼、密碼＝身分證後 8 碼；首次登入自動建檔）
 * 寫入帳款檔 ao_plyedr_prem：網投客戶 iofficer=ec9999；業代 iofficer=使用代號；保經業代另寫 ibroker=使用代號
 * 簽章金鑰：環境變數 AUTH_SECRET（未設定時沿用 LEDGER_API_KEY）
 */
const crypto = require('crypto');

const USER_TYPES = { E: '公司業代', B: '保經業代', C: '網投客戶' };
const ONLINE_OFFICER = 'ec9999';
const SESSION_COOKIE = 'bsk_sess';
const SESSION_HOURS = 12;
const MAX_FAILS = 5;          // 業代密碼連續錯誤次數上限
const LOCK_MINUTES = 15;      // 超過上限鎖定時間

const AUTH_SCHEMA = `
-- ═════════ 系統帳號 ═════════
CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- 業代密碼以 bcrypt（crypt/gen_salt）儲存

CREATE TABLE IF NOT EXISTS sys_users (
  id            BIGSERIAL PRIMARY KEY,
  user_type     CHAR(1)     NOT NULL CHECK (user_type IN ('E', 'B', 'C')), -- E 公司業代 / B 保經業代 / C 網投客戶
  user_code     VARCHAR(10) NOT NULL,          -- 使用代號：業代 6 碼；網投客戶為身分證前 2 碼
  user_name     VARCHAR(40) NOT NULL DEFAULT '',
  pwd_hash      TEXT,                          -- 業代密碼（bcrypt）；網投客戶不存密碼
  id_hmac       CHAR(64),                      -- 網投客戶：身分證的 HMAC（不存明碼）
  active        BOOLEAN     NOT NULL DEFAULT true,
  fail_count    INTEGER     NOT NULL DEFAULT 0,
  locked_until  TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (user_type = 'C' OR (user_code ~ '^[A-Za-z0-9]{6}$' AND pwd_hash IS NOT NULL)),
  CHECK (user_type <> 'C' OR id_hmac IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_sys_users_code ON sys_users (upper(user_code)) WHERE user_type <> 'C';
CREATE UNIQUE INDEX IF NOT EXISTS ux_sys_users_idh  ON sys_users (id_hmac) WHERE user_type = 'C';
`;

function secret() {
  const s = process.env.AUTH_SECRET || process.env.LEDGER_API_KEY;
  if (s) return s;
  if (process.env.VERCEL) throw Object.assign(new Error('伺服器未設定 AUTH_SECRET'), { status: 503 });
  return 'dev-only-secret'; // 本機開發
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const hmac = (data) => crypto.createHmac('sha256', secret()).update(data).digest();

/** 簽章憑證：base64url(JSON).base64url(HMAC) */
function sign(payload) {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${b64u(hmac(body))}`;
}
function verify(token, kind) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const want = hmac(body);
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let p;
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (_) { return null; }
  if (!p || p.k !== kind || !(p.exp > Date.now())) return null;
  return p;
}

/** 網投客戶身分證 → HMAC（查詢用，不存明碼） */
const idHmac = (idNo) => hmac('ID:' + String(idNo).toUpperCase()).toString('hex');

// ── 機器人驗證碼：4 位數字，以筆畫路徑繪製（SVG 內沒有數字文字） ──
// 每個數字的筆畫，座標在 10×16 的格子裡
const STROKES = {
  0: [[[1, 1], [9, 1], [9, 15], [1, 15], [1, 1]]],
  1: [[[3, 4], [6, 1], [6, 15]], [[3, 15], [9, 15]]],
  2: [[[1, 3], [3, 1], [8, 1], [9, 4], [1, 15], [9, 15]]],
  3: [[[1, 1], [9, 1], [5, 7], [9, 10], [8, 15], [1, 15]]],
  4: [[[7, 15], [7, 1], [1, 11], [10, 11]]],
  5: [[[9, 1], [1, 1], [1, 7], [8, 7], [9, 11], [8, 15], [1, 15]]],
  6: [[[8, 1], [2, 4], [1, 15], [9, 15], [9, 8], [1, 8]]],
  7: [[[1, 1], [9, 1], [4, 15]], [[3, 8], [8, 8]]],
  8: [[[1, 1], [9, 1], [9, 15], [1, 15], [1, 1]], [[1, 8], [9, 8]]],
  9: [[[9, 8], [1, 8], [1, 1], [9, 1], [8, 12], [2, 15]]],
};
const rnd = (a, b) => a + Math.random() * (b - a);

function captchaSvg(answer) {
  const W = 130, H = 44;
  const parts = [];
  for (let i = 0; i < 6; i++) { // 干擾線
    parts.push(`<path d="M${rnd(0, W).toFixed(1)} ${rnd(0, H).toFixed(1)} Q${rnd(0, W).toFixed(1)} ${rnd(0, H).toFixed(1)} ${rnd(0, W).toFixed(1)} ${rnd(0, H).toFixed(1)}" stroke="hsl(${Math.floor(rnd(0, 360))},40%,65%)" stroke-width="${rnd(0.8, 1.6).toFixed(1)}" fill="none"/>`);
  }
  for (let i = 0; i < 30; i++) parts.push(`<circle cx="${rnd(0, W).toFixed(1)}" cy="${rnd(0, H).toFixed(1)}" r="${rnd(0.5, 1.4).toFixed(1)}" fill="#999"/>`);
  [...answer].forEach((ch, i) => {
    const ang = rnd(-0.35, 0.35), sk = rnd(-0.25, 0.25), sc = rnd(1.55, 1.8);
    const ox = 14 + i * 28 + rnd(-3, 3), oy = 8 + rnd(-3, 3);
    const tf = ([x, y]) => {
      const jx = x + rnd(-0.4, 0.4), jy = y + rnd(-0.4, 0.4);
      const rx = (jx - 5) * Math.cos(ang) - (jy - 8) * Math.sin(ang) + sk * (jy - 8);
      const ry = (jx - 5) * Math.sin(ang) + (jy - 8) * Math.cos(ang);
      return `${(ox + 5 * sc * 0.8 + rx * sc * 0.8).toFixed(1)} ${(oy + 8 * sc * 0.8 + ry * sc * 0.8).toFixed(1)}`;
    };
    const color = `hsl(${Math.floor(rnd(0, 360))},60%,30%)`;
    for (const s of STROKES[ch]) {
      parts.push(`<path d="M${s.map(tf).join(' L')}" stroke="${color}" stroke-width="${rnd(2, 2.8).toFixed(1)}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`);
    }
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#f4f1e8"/>${parts.join('')}</svg>`;
}

/** 產生驗證碼：回傳圖片（data URI）與簽章憑證（5 分鐘有效） */
function newCaptcha() {
  const answer = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  const n = b64u(crypto.randomBytes(9));
  const token = sign({ k: 'cap', n, h: b64u(hmac(`CAP:${n}:${answer}`)), exp: Date.now() + 5 * 60 * 1000 });
  return { token, image: 'data:image/svg+xml;base64,' + Buffer.from(captchaSvg(answer)).toString('base64') };
}
function checkCaptcha(token, answer) {
  const p = verify(token, 'cap');
  if (!p || !/^\d{4}$/.test(String(answer || ''))) return false;
  const want = Buffer.from(p.h, 'base64url');
  const got = hmac(`CAP:${p.n}:${answer}`);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

// ── 登入 Cookie ──
function parseCookies(headers) {
  const out = {};
  for (const part of String(headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const isLocal = (headers) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(String(headers.host || ''));

function sessionCookie(user, headers) {
  const token = sign({ k: 'sess', t: user.user_type, c: user.user_code, n: user.user_name || '', exp: Date.now() + SESSION_HOURS * 3600 * 1000 });
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${isLocal(headers) ? '' : '; Secure'}`;
}
const clearCookie = (headers) => `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isLocal(headers) ? '' : '; Secure'}`;

/** 目前登入者 { t, c, n } 或 null */
function currentUser(headers) {
  return verify(parseCookies(headers)[SESSION_COOKIE], 'sess');
}

/** 跨系統代碼憑證（Menu 帶到汽車險網投，出單時回傳給住火系統辨識業代） */
const ssoToken = (u) => sign({ k: 'sso', t: u.t, c: u.c, exp: Date.now() + SESSION_HOURS * 3600 * 1000 });
const verifySso = (token) => verify(token, 'sso');

/** 依登入者決定帳款檔的經辦人／經紀人 */
function officerOf(u) {
  if (!u || u.t === 'C') return { iofficer: ONLINE_OFFICER, ibroker: '' }; // 帳款檔文字欄位不可為 NULL
  if (u.t === 'B') return { iofficer: u.c, ibroker: u.c };
  return { iofficer: u.c, ibroker: '' };
}

module.exports = {
  USER_TYPES, ONLINE_OFFICER, MAX_FAILS, LOCK_MINUTES, AUTH_SCHEMA,
  idHmac, newCaptcha, checkCaptcha, sessionCookie, clearCookie, currentUser, ssoToken, verifySso, officerOf,
};
