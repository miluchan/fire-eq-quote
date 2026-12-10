const crypto = require('crypto');
/**
 * 資料存取層
 * - 有 DATABASE_URL（Vercel × Neon 整合會自動注入）：連 Neon PostgreSQL
 * - 沒有：記憶體模式（用 refdata.js，資料不會保存），只供本機先看畫面
 */
const R = require('./refdata');

let pool = null;
const mem = { quotes: new Map(), seq: new Map(), ledger: [], policySeq: new Map() };
const L = require('./ledger');
const C = require('./commission');

/**
 * 出單時寫入佣金帳款檔（同一交易；用 SAVEPOINT，佣金寫入失敗不影響出單，之後由 /api/init 補建）
 */
async function writeCommissionSafe(client, ledgerId) {
  await client.query('SAVEPOINT comm');
  try {
    const r = await C.writeCommission(client, ledgerId);
    await client.query('RELEASE SAVEPOINT comm');
    return r;
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT comm');
    console.error('佣金帳款寫入失敗（出單照常）', ledgerId, e.message);
    return { created: false, reason: e.message };
  }
}

function dbUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
}

function usingDb() {
  return Boolean(dbUrl());
}

function getPool() {
  if (!pool) {
    const { Pool, types } = require('pg');
    types.setTypeParser(1082, (v) => v); // DATE 以 'YYYY-MM-DD' 字串回傳，避免時區位移
    const url = dbUrl();
    pool = new Pool({
      connectionString: url,
      ssl: /sslmode=/.test(url) ? undefined : { rejectUnauthorized: true },
      max: 3, // Serverless：每個函式實例只開少量連線（走 Neon pooler）
      idleTimeoutMillis: 10000,
    });
  }
  return pool;
}

/** 直接執行（可多句 SQL，初始化用） */
async function exec(sql) {
  return getPool().query(sql);
}

async function q(sql, params) {
  return (await getPool().query(sql, params)).rows;
}

/** 載入所有參考資料（下拉選單 + 計算用費率表） */
async function loadRefData() {
  if (!usingDb()) {
    return {
      zips: R.ZIPS,
      costs: R.BUILDING_COSTS.flatMap(([min, max, ...p]) =>
        p.map((v, i) => ({ version: R.BUILDING_COST_VERSION, floor_min: min, floor_max: max, cost_region: i + 1, price_per_ping: v }))),
      structures: R.STRUCTURES,
      roofs: R.ROOFS,
      grades: R.GRADES,
      shortRates: Object.entries(R.SHORT_RATES).flatMap(([product, l]) => l.map(([months, pct]) => ({ product, months, pct }))),
      settings: Object.fromEntries(Object.entries(R.SETTINGS).map(([k, v]) => [k, String(v)])),
      banks: R.BANKS.map(([code, name]) => ({ code, name })),
      nationalities: R.NATIONALITIES.map(([code, name]) => ({ code, name })),
      plans: R.PLANS,
      coverages: R.COVERAGES,
      coverageOptions: R.COVERAGE_OPTIONS,
      coveragePremiums: R.COVERAGE_PREMIUMS,
      coverageRates: R.COVERAGE_RATE_ROWS,
      status1: R.STATUS1,
      status2: R.STATUS2,
    };
  }
  const [zips, costs, structures, roofs, grades, shortRates, settings, banks, nationalities,
    plans, coverages, coverageOptions, coveragePremiums, coverageRates] = await Promise.all([
    q('SELECT zip, county, district, cost_region FROM zip_codes ORDER BY zip'),
    q(`SELECT version, floor_min, floor_max, cost_region, price_per_ping FROM building_costs
       WHERE version = (SELECT max(version) FROM building_costs) ORDER BY floor_min, cost_region`),
    q('SELECT code, name, cost_factor::float, flat_price, default_grade FROM structure_codes ORDER BY code'),
    q('SELECT code, name, grade_shift FROM roof_codes ORDER BY code'),
    q('SELECT code, name, fire_rate::float FROM building_grades ORDER BY code'),
    q('SELECT product, months, pct::float FROM short_rates ORDER BY product, months'),
    q('SELECT key, value FROM settings'),
    q('SELECT code, name FROM banks ORDER BY code'),
    q('SELECT code, name FROM nationalities ORDER BY CASE WHEN code = \'158\' THEN 0 ELSE 1 END, code'),
    q('SELECT code, name, kind, prop_label, prop_base_fee::float, prop_rate::float, sort FROM plans WHERE active ORDER BY sort'),
    q('SELECT code, name, sum_label, calc, required, default_on, sort FROM coverages WHERE active ORDER BY sort'),
    q('SELECT coverage_code, value, is_default, sort FROM coverage_options ORDER BY coverage_code, sort'),
    q('SELECT plan_code, coverage_code, value, premium::float, estimated FROM coverage_premiums'),
    q('SELECT plan_code, coverage_code, rate::float FROM coverage_rates'),
  ]);
  return {
    zips, costs, structures, roofs, grades, shortRates,
    settings: Object.fromEntries(settings.map((s) => [s.key, s.value])),
    banks, nationalities,
    plans, coverages, coverageOptions, coveragePremiums, coverageRates,
    status1: R.STATUS1,
    status2: R.STATUS2,
  };
}

/** 產生要保號碼：H + 民國年月日(7) + 流水號(4)，例 H11511130001 */
async function nextQuoteNo() {
  const now = new Date(Date.now() + 8 * 3600 * 1000); // 台灣時間
  const day = now.toISOString().slice(0, 10);
  const roc = `${now.getUTCFullYear() - 1911}${day.slice(5, 7)}${day.slice(8, 10)}`;
  let n;
  if (!usingDb()) {
    n = (mem.seq.get(day) || 0) + 1;
    mem.seq.set(day, n);
  } else {
    const rows = await q(
      `INSERT INTO quote_seq (day, last) VALUES ($1, 1)
       ON CONFLICT (day) DO UPDATE SET last = quote_seq.last + 1 RETURNING last`, [day]);
    n = rows[0].last;
  }
  return `H${roc}${String(n).padStart(4, '0')}`;
}

const COLS = [
  'quote_no', 'prev_quote_no', 'plan_code', 'status1', 'status2', 'location_zip', 'total_floors', 'area_ping', 'build_year',
  'structure_code', 'roof_code', 'grade_code', 'decoration_per_ping',
  'building_sum', 'movable_auto_sum', 'movable_add_sum', 'eq_sum',
  'prop_sum', 'eq_already', 'coverages', 'lines', 'confirmed_at',
  'fire_premium', 'eq_premium', 'home_premium', 'total_premium', 'calc_detail',
  'insured', 'applicant', 'property_zip', 'property_addr', 'mail_zip', 'mail_addr',
  'period_start', 'period_end', 'period_months', 'mortgagee_bank', 'mortgagee_name',
];

async function saveQuote(rec) {
  if (!rec.quote_no) rec.quote_no = await nextQuoteNo();
  if (!usingDb()) {
    const prev = mem.quotes.get(rec.quote_no);
    const row = { ...prev, ...rec, updated_at: new Date().toISOString(), created_at: prev?.created_at || new Date().toISOString() };
    mem.quotes.set(rec.quote_no, row);
    return row;
  }
  const vals = COLS.map((c) => {
    const v = rec[c];
    if (v === undefined || v === '') return null;
    return typeof v === 'object' && v !== null && !(v instanceof Date) ? JSON.stringify(v) : v;
  });
  const placeholders = COLS.map((_, i) => `$${i + 1}`).join(', ');
  const updates = COLS.filter((c) => c !== 'quote_no').map((c) => `${c} = EXCLUDED.${c}`).join(', ');
  const rows = await q(
    `INSERT INTO quotes (${COLS.join(', ')}) VALUES (${placeholders})
     ON CONFLICT (quote_no) DO UPDATE SET ${updates}, updated_at = now()
     RETURNING *`, vals);
  return rows[0];
}

async function getQuote(quoteNo) {
  if (!usingDb()) {
    const r = mem.quotes.get(quoteNo);
    return r && !r.deleted_at ? r : null;
  }
  const rows = await q('SELECT * FROM quotes WHERE quote_no = $1 AND deleted_at IS NULL', [quoteNo]);
  return rows[0] || null;
}

/** 依報價單號或被保險人身分證/統編，找最近一筆（載入前期資料用） */
async function findLatest(keyword) {
  if (!usingDb()) {
    const list = [...mem.quotes.values()].filter((x) => !x.deleted_at && (x.quote_no === keyword || x.insured?.id_no === keyword));
    return list.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null;
  }
  const rows = await q(
    `SELECT * FROM quotes WHERE deleted_at IS NULL AND (quote_no = $1 OR insured->>'id_no' = $1)
     ORDER BY created_at DESC LIMIT 1`, [keyword]);
  return rows[0] || null;
}

/** 查詢一覽表：關鍵字（報價單號 / 要保人姓名 / 要保人或被保險人 ID）＋狀態篩選 */
async function listQuotes({ kw = '', status1 = '', status2 = '', limit = 200 } = {}) {
  const k = String(kw).trim();
  if (!usingDb()) {
    const K = k.toUpperCase();
    return [...mem.quotes.values()]
      .filter((x) => !x.deleted_at)
      .filter((x) => !k || x.quote_no.includes(K) || (x.applicant?.name || '').includes(k)
        || (x.applicant?.id_no || '').toUpperCase() === K || (x.insured?.id_no || '').toUpperCase() === K)
      .filter((x) => !status1 || x.status1 === status1)
      .filter((x) => !status2 || x.status2 === status2)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, limit)
      .map((x) => ({
        quote_no: x.quote_no, plan_code: x.plan_code, applicant_name: x.applicant?.name || '',
        period_start: x.period_start, period_end: x.period_end,
        fire_premium: x.fire_premium, eq_premium: x.eq_premium, home_premium: x.home_premium,
        total_premium: x.total_premium, status1: x.status1, status2: x.status2, created_at: x.created_at,
      }));
  }
  return q(
    `SELECT quote_no, plan_code, applicant->>'name' AS applicant_name,
            to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end,
            fire_premium, eq_premium, home_premium, total_premium, status1, status2, created_at
       FROM quotes
      WHERE deleted_at IS NULL
        AND ($1 = '' OR quote_no ILIKE '%' || $1 || '%' OR applicant->>'name' ILIKE '%' || $1 || '%'
             OR upper(applicant->>'id_no') = upper($1) OR upper(insured->>'id_no') = upper($1))
        AND ($2 = '' OR status1 = $2)
        AND ($3 = '' OR status2 = $3)
      ORDER BY created_at DESC
      LIMIT $4`, [k, status1, status2, limit]);
}

/** 刪除（軟刪除，資料保留） */
async function deleteQuote(quoteNo) {
  if (!usingDb()) {
    const r = mem.quotes.get(quoteNo);
    if (r) r.deleted_at = new Date().toISOString();
    return Boolean(r);
  }
  const rows = await q('UPDATE quotes SET deleted_at = now() WHERE quote_no = $1 AND deleted_at IS NULL RETURNING quote_no', [quoteNo]);
  return rows.length > 0;
}

class DbError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** 台灣今天 'YYYY-MM-DD' */
function taipeiToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * 確認出單（單一交易）：
 * 鎖定報價單 → 檢查「已要保」→ 取保單號 → 寫入 ao_plyedr_prem → 報價單改「已出單」
 * build(q, policyNo, day) 回傳要寫入帳款檔的欄位
 */
async function issuePolicy(quoteNo, build) {
  if (!usingDb()) {
    const q = mem.quotes.get(quoteNo);
    if (!q || q.deleted_at) throw new DbError(404, '查無此報價單號');
    if (q.status1 !== '已要保') throw new DbError(409, `報價單狀態為「${q.status1}」，需「已要保」才能出單`);
    const day = taipeiToday();
    const policyNo = L.policyNoOf(day, memNextSeq('PF', day), 'PF');
    const row = { id: mem.ledger.length + 1, created_at: new Date().toISOString() };
    for (const f of L.LEDGER_FIELDS) row[f.name] = f.type === 'DATE' ? null : /^(DECIMAL|INTEGER|SMALLINT)/.test(f.type) ? 0 : '';
    Object.assign(row, build(q, policyNo, day));
    row.mprem = Number(row.mprem).toFixed(4);
    mem.ledger.push(row);
    Object.assign(q, { status1: '已出單', policy_no: policyNo, issued_at: new Date().toISOString() });
    return { policyNo, ledger: row, quote: q };
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const { rows: [q] } = await client.query(
      'SELECT * FROM quotes WHERE quote_no = $1 AND deleted_at IS NULL FOR UPDATE', [quoteNo]);
    if (!q) throw new DbError(404, '查無此報價單號');
    if (q.status1 !== '已要保') throw new DbError(409, `報價單狀態為「${q.status1}」，需「已要保」才能出單`);
    if (q.policy_no) throw new DbError(409, `此報價單已出單（保單號碼 ${q.policy_no}）`);

    const { rows: [d] } = await client.query(`SELECT to_char((now() AT TIME ZONE 'Asia/Taipei')::date, 'YYYY-MM-DD') AS day`);
    const policyNo = await nextPolicyNo(client, 'PF', d.day);

    const rec = build(q, policyNo, d.day);
    const cols = Object.keys(rec);
    const { rows: [ledger] } = await client.query(
      `INSERT INTO ao_plyedr_prem (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      cols.map((c) => rec[c]));
    await writeCommissionSafe(client, ledger.id);
    const { rows: [quote] } = await client.query(
      `UPDATE quotes SET status1 = '已出單', policy_no = $2, issued_at = now(), updated_at = now()
        WHERE quote_no = $1 RETURNING *`, [quoteNo, policyNo]);
    await client.query('COMMIT');
    return { policyNo, ledger, quote };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

function memNextSeq(prefix, day) {
  const k = `${prefix}|${day}`;
  const n = (mem.policySeq.get(k) || 0) + 1;
  mem.policySeq.set(k, n);
  return n;
}

/** 取下一個保單號碼（同一交易內呼叫；依字軌＋日期流水） */
async function nextPolicyNo(client, prefix, day) {
  const { rows: [s] } = await client.query(
    `INSERT INTO policy_no_seq (prefix, day, last) VALUES ($1, $2, 1)
     ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [prefix, day]);
  return L.policyNoOf(day, s.last, prefix);
}

/**
 * 外部系統出單（例：汽車險網投）：單一交易
 * 同一 source + extRef + 保單字軌只會出一次；重送時直接回傳原保單號（冪等）
 * build(item, policyNo, day) 回傳要寫入帳款檔的欄位
 */
async function issueExternal({ source, extRef, items, payment }, build) {
  if (!usingDb()) {
    mem.extIssue = mem.extIssue || new Map();
    const day = taipeiToday();
    const newIds = [];
    const policies = items.map((it) => {
      const key = `${source}|${extRef}|${it.kind}`;
      if (mem.extIssue.has(key)) return { kind: it.kind, policyNo: mem.extIssue.get(key), existed: true };
      const policyNo = L.policyNoOf(day, memNextSeq(it.kind, day), it.kind);
      const row = { id: mem.ledger.length + 1, created_at: new Date().toISOString() };
      for (const f of L.LEDGER_FIELDS) row[f.name] = f.type === 'DATE' ? null : /^(DECIMAL|INTEGER|SMALLINT)/.test(f.type) ? 0 : '';
      Object.assign(row, build(it, policyNo, day));
      mem.ledger.push(row);
      newIds.push(row.id);
      mem.extIssue.set(key, policyNo);
      return { kind: it.kind, policyNo, existed: false };
    });
    let receipt = null;
    if (payment && newIds.length) {
      const amount = mem.ledger.filter((r) => newIds.includes(r.id)).reduce((t, r) => t + Number(r.mprem_nt), 0);
      receipt = memReceiveAndApply({ ...payment, day: payment.day || day, source, refNo: extRef, amount, ledgerIds: newIds });
    }
    return { day, policies, receipt };
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    // 同一張來源單據序列化，避免兩個請求同時出單
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${source}|${extRef}`]);
    const { rows: [d] } = await client.query(`SELECT to_char((now() AT TIME ZONE 'Asia/Taipei')::date, 'YYYY-MM-DD') AS day`);
    const policies = [];
    const newIds = [];
    let amount = 0;
    for (const it of items) {
      const { rows: [ex] } = await client.query(
        'SELECT ipolicy1 FROM ext_policy_issue WHERE source = $1 AND ext_ref = $2 AND kind = $3', [source, extRef, it.kind]);
      if (ex) { policies.push({ kind: it.kind, policyNo: ex.ipolicy1, existed: true }); continue; }
      const policyNo = await nextPolicyNo(client, it.kind, d.day);
      const rec = build(it, policyNo, d.day);
      const cols = Object.keys(rec);
      const { rows: [ins] } = await client.query(
        `INSERT INTO ao_plyedr_prem (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
        cols.map((c) => rec[c]));
      newIds.push(ins.id);
      await writeCommissionSafe(client, ins.id);
      amount += Number(rec.mprem_nt);
      await client.query(
        'INSERT INTO ext_policy_issue (source, ext_ref, kind, ipolicy1) VALUES ($1, $2, $3, $4)',
        [source, extRef, it.kind, policyNo]);
      policies.push({ kind: it.kind, policyNo, existed: false });
    }
    // 已線上繳費：金流入帳 → 暫收 → 沖銷（強制＋任意共用一張收費單號）
    const receipt = payment && newIds.length
      ? await receiveAndApply(client, { ...payment, day: payment.day || d.day, source, refNo: extRef, amount, ledgerIds: newIds })
      : null;
    await client.query('COMMIT');
    return { day: d.day, policies, receipt };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ═════════ 系統帳號 ═════════
const A = require('./auth');
const memHash = (pw, salt = crypto.randomBytes(8).toString('hex')) => `${salt}$${crypto.scryptSync(String(pw), salt, 32).toString('hex')}`;
const memCheck = (pw, h) => { const [salt] = String(h).split('$'); return memHash(pw, salt) === h; };
function memUsers() {
  if (!mem.users) { // 本機記憶體模式的測試帳號（密碼 12345678）
    mem.users = [
      { id: 1, user_type: 'E', user_code: 'E00001', user_name: '測試公司業代', pwd_hash: memHash('12345678'), active: true, fail_count: 0, locked_until: null },
      { id: 2, user_type: 'B', user_code: 'B00001', user_name: '測試保經業代', pwd_hash: memHash('12345678'), active: true, fail_count: 0, locked_until: null },
    ];
  }
  return mem.users;
}

/**
 * 業代登入：代號＋密碼；連續錯誤 MAX_FAILS 次鎖定 LOCK_MINUTES 分鐘
 * 回傳 { user } 或 { error }
 */
async function loginAgent(type, code, password) {
  const fail = { error: '使用代號或密碼錯誤' };
  if (!usingDb()) {
    const u = memUsers().find((x) => x.user_type === type && x.user_code.toUpperCase() === code.toUpperCase());
    if (!u || !u.active) return fail;
    if (u.locked_until && u.locked_until > Date.now()) return { error: `密碼錯誤次數過多，已鎖定 ${A.LOCK_MINUTES} 分鐘` };
    if (!memCheck(password, u.pwd_hash)) {
      u.fail_count += 1;
      if (u.fail_count >= A.MAX_FAILS) { u.locked_until = Date.now() + A.LOCK_MINUTES * 60000; u.fail_count = 0; }
      return fail;
    }
    u.fail_count = 0; u.locked_until = null; u.last_login_at = new Date().toISOString();
    return { user: { user_type: u.user_type, user_code: u.user_code, user_name: u.user_name } };
  }
  const [u] = await q(
    `SELECT id, user_type, user_code, user_name, active, (locked_until > now()) AS locked,
            (pwd_hash = crypt($3, pwd_hash)) AS pw_ok
       FROM sys_users WHERE user_type = $1 AND upper(user_code) = upper($2)`, [type, code, password]);
  if (!u || !u.active) return fail;
  if (u.locked) return { error: `密碼錯誤次數過多，已鎖定 ${A.LOCK_MINUTES} 分鐘` };
  if (!u.pw_ok) {
    await q(`UPDATE sys_users SET
               locked_until = CASE WHEN fail_count + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END,
               fail_count   = CASE WHEN fail_count + 1 >= $2 THEN 0 ELSE fail_count + 1 END
             WHERE id = $1`, [u.id, A.MAX_FAILS, A.LOCK_MINUTES]);
    return fail;
  }
  await q('UPDATE sys_users SET fail_count = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [u.id]);
  return { user: { user_type: u.user_type, user_code: u.user_code, user_name: u.user_name } };
}

/** 網投客戶登入：首次登入自動建檔（只存身分證 HMAC） */
async function loginCustomer(code, idHmac) {
  if (!usingDb()) {
    let u = memUsers().find((x) => x.user_type === 'C' && x.id_hmac === idHmac);
    if (!u) { u = { id: memUsers().length + 1, user_type: 'C', user_code: code, user_name: '', id_hmac: idHmac, active: true }; mem.users.push(u); }
    if (!u.active) return { error: '此帳號已停用' };
    return { user: { user_type: 'C', user_code: u.user_code, user_name: u.user_name } };
  }
  const [u] = await q(
    `INSERT INTO sys_users (user_type, user_code, id_hmac, last_login_at) VALUES ('C', $1, $2, now())
     ON CONFLICT (id_hmac) WHERE user_type = 'C' DO UPDATE SET last_login_at = now()
     RETURNING user_type, user_code, user_name, active`, [code, idHmac]);
  if (!u.active) return { error: '此帳號已停用' };
  return { user: u };
}

// ═════════ 理賠帳款檔 ═════════
const CL = require('./claims');

/**
 * 理賠結案寫入理賠帳款檔（主檔＋明細，單一交易）
 * c: { claimNo, policyNo, description, items: [{ kind: 'CC'|'AC', amount }] }
 * 同一受理號碼已結案過 → 回傳原賠款號碼（existed: true），不重複寫入
 */
/**
 * 理賠付款狀況（付款單 claim_pay 由財會系統建立）
 * 回傳 { iclose: { dclose, fstl_sta, claim_amt, compulsory, voluntary, paid_amt, paid_date, paid_off } }
 */
async function claimPayStatus(icloses) {
  if (!usingDb()) return {};
  const p = getPool();
  const { rows } = await p.query(
    `SELECT rtrim(c.iclose) AS iclose, c.dclose, rtrim(c.fstl_sta) AS fstl_sta,
            COALESCE(SUM(round(d.mstl_nt)), 0)::bigint AS claim_amt,
            COALESCE(SUM(round(d.mstl_nt)) FILTER (WHERE rtrim(d.insure_kind) = '5111'), 0)::bigint AS compulsory,
            COALESCE(SUM(round(d.mstl_nt)) FILTER (WHERE rtrim(d.insure_kind) <> '5111'), 0)::bigint AS voluntary
       FROM ao_stl_close c
       LEFT JOIN ao_stl_close_dtl d ON d.iclose = c.iclose AND d.iclose_type = c.iclose_type AND d.fstl = c.fstl
      WHERE c.fstl = '1' AND rtrim(c.iclose) = ANY($1)
      GROUP BY c.iclose, c.dclose, c.fstl_sta`, [icloses]);
  const out = {};
  for (const r of rows) {
    out[r.iclose] = { dclose: r.dclose, fstl_sta: r.fstl_sta, claim_amt: Number(r.claim_amt), compulsory: Number(r.compulsory),
      voluntary: Number(r.voluntary), paid_amt: 0, paid_date: null, paid_off: false };
  }
  const { rows: [t] } = await p.query("SELECT to_regclass('public.claim_pay') IS NOT NULL AS ok");
  if (t.ok && rows.length) {
    const { rows: pays } = await p.query(
      `SELECT rtrim(iclose) AS iclose, SUM(amount)::bigint AS paid_amt, max(pay_date) AS paid_date
         FROM claim_pay WHERE status = '已付款' AND rtrim(iclose) = ANY($1) GROUP BY 1`, [icloses]);
    for (const x of pays) {
      if (!out[x.iclose]) continue;
      out[x.iclose].paid_amt = Number(x.paid_amt);
      out[x.iclose].paid_date = x.paid_date;
    }
  }
  for (const v of Object.values(out)) v.paid_off = v.claim_amt > 0 && v.paid_amt >= v.claim_amt;
  return out;
}


// ═════════ 未決賠款檔（已報未付） ═════════
async function reserveTableReady(client) {
  const { rows: [r] } = await client.query("SELECT to_regclass('public.ao_claim_reserve') IS NOT NULL AS ok");
  return r.ok;
}
async function writeReserve(client, x, kind, amount, status, source, day) {
  const { rows: [old] } = await client.query('SELECT * FROM ao_claim_reserve WHERE iclaim = $1 AND insure_kind = $2 FOR UPDATE', [x.claimNo, kind]);
  const before = old ? Number(old.mest) : 0;
  const oldStatus = old ? old.status.trim() : '';
  if (old && before === amount && oldStatus === status) return false;
  if (!old && amount === 0 && status === '未決') return false;
  await client.query(
    `INSERT INTO ao_claim_reserve (iclaim, insure_kind, ipolicy1, description, dreport, mest, status, dupdate)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (iclaim, insure_kind) DO UPDATE SET ipolicy1 = COALESCE(NULLIF($3, ''), ao_claim_reserve.ipolicy1),
       description = COALESCE(NULLIF($4, ''), ao_claim_reserve.description), mest = $6, status = $7, dupdate = $8, updated_at = now()`,
    [x.claimNo, kind, x.policyNo || '', String(x.description || '').slice(0, 60), x.reportDate || day, amount, status, day]);
  await client.query(
    `INSERT INTO ao_claim_reserve_log (iclaim, insure_kind, dchange, mest_before, mest, status, source) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [x.claimNo, kind, day, before, amount, status, source]);
  return true;
}
/** 結案／註銷：該案各險類未決轉 0 */
async function reserveSettle(client, claimNo, day, status, source) {
  if (!(await reserveTableReady(client))) return;
  const { rows } = await client.query(`SELECT insure_kind FROM ao_claim_reserve WHERE iclaim = $1 AND status = '未決'`, [claimNo]);
  for (const r of rows) await writeReserve(client, { claimNo }, r.insure_kind.trim(), 0, status, source, day);
}
/**
 * 預估確立（理賠系統）：x = { claimNo, policyNo, description, reportDate, void, items:[{kind, amount}] }
 * 已結案的案件不再異動；註銷 → 各險類 0、已註銷
 */
async function setClaimReserve(x) {
  if (!usingDb()) return { ok: true, changed: 0 };
  const day = taipeiToday();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['claim|CAR|' + x.claimNo]);
    const { rows: [closed] } = await client.query(
      `SELECT iclose FROM ao_stl_close WHERE sys_source = 'CAR' AND iclaim = $1 AND fstl = '1' AND iclose_type = '1'`, [x.claimNo]);
    if (closed) { await client.query('ROLLBACK'); throw new DbError(409, `案件已結案（賠款號碼 ${closed.iclose.trim()}），不能再調整預估`); }
    let changed = 0;
    if (x.void) {
      const { rows } = await client.query(`SELECT insure_kind FROM ao_claim_reserve WHERE iclaim = $1 AND status = '未決'`, [x.claimNo]);
      for (const r of rows) if (await writeReserve(client, x, r.insure_kind.trim(), 0, '已註銷', '註銷', day)) changed += 1;
    } else {
      for (const it of x.items) if (await writeReserve(client, x, it.kind, it.amount, '未決', '預估確立', day)) changed += 1;
    }
    await client.query('COMMIT');
    const { rows: now } = await getPool().query('SELECT insure_kind, mest, status FROM ao_claim_reserve WHERE iclaim = $1 ORDER BY insure_kind', [x.claimNo]);
    return { ok: true, changed, reserves: now.map((r) => ({ kind: r.insure_kind.trim(), amount: Number(r.mest), status: r.status.trim() })) };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function closeClaim(c) {
  const day = taipeiToday();
  if (!usingDb()) {
    mem.stlClose = mem.stlClose || []; mem.stlCloseDtl = mem.stlCloseDtl || [];
    const ex = mem.stlClose.find((r) => r.sys_source === 'CAR' && r.iclaim === c.claimNo && r.fstl === '1');
    if (ex) return { iclose: ex.iclose, existed: true, amount: ex.mstl_sum_nt, day: ex.dclose };
    const iclose = L.policyNoOf(day, memNextSeq('SC', day), 'SC');
    const { master, details } = CL.buildClaimClose(c, iclose, day);
    mem.stlClose.push({ id: mem.stlClose.length + 1, ...master, iacc: '', dacc: null });
    mem.stlCloseDtl.push(...details);
    return { iclose, existed: false, amount: master.mstl_sum_nt, day };
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['claim|CAR|' + c.claimNo]);
    const { rows: [ex] } = await client.query(
      `SELECT iclose, mstl_sum_nt, dclose FROM ao_stl_close WHERE sys_source = 'CAR' AND iclaim = $1 AND fstl = '1' AND iclose_type = '1'`, [c.claimNo]);
    if (ex) {
      await client.query('ROLLBACK');
      return { iclose: ex.iclose.trim(), existed: true, amount: ex.mstl_sum_nt, day: ex.dclose };
    }
    const iclose = await nextPolicyNo(client, 'SC', day);
    const { master, details } = CL.buildClaimClose(c, iclose, day);
    const ins = async (table, rec) => {
      const cols = Object.keys(rec);
      await client.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map((k) => rec[k]));
    };
    await ins('ao_stl_close', master);
    for (const d of details) await ins('ao_stl_close_dtl', d);
    await reserveSettle(client, c.claimNo, day, '已結案', '結案'); // 未決賠款檔轉已結案（0）
    await client.query('COMMIT');
    return { iclose, existed: false, amount: master.mstl_sum_nt, day };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ═════════ 收費：金流入帳 → 立暫收保費檔 → 保費沖銷 → 帳款壓已收費、立銀行存款檔 ═════════
// 之後「傳票開立」依銀行存款檔開收入傳票（借 銀行存款／貸 應收保費），再把傳票號碼壓回銀行存款檔

/**
 * 金流入帳＋沖銷（需在交易內呼叫）
 * pay: { day, source, refNo, payer, payCond, amount, ledgerIds }
 * 1. 立暫收保費檔（給收費單號 R + 民國年月日 + 4 碼）
 * 2. 金額與這些帳款的應收保費合計相符 → 帳款檔壓已收費（frcvpay P、dpay、ipay、fpay_cond）
 *    → 立銀行存款檔（存入預設收費帳戶，傳票號碼待開傳票時回壓）→ 暫收改已沖銷
 *    金額不符 → 留在暫收（未沖銷），等人工處理
 */
async function receiveAndApply(client, pay) {
  if (!usingDb()) return memReceiveAndApply(pay);
  const rcvNo = await nextPolicyNo(client, 'R', pay.day);
  const { rows: [sus] } = await client.query(
    `INSERT INTO prem_suspense (rcv_no, rcv_date, source, ref_no, payer, amount, pay_cond)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [rcvNo, pay.day, pay.source, String(pay.refNo || '').slice(0, 40), String(pay.payer || '').slice(0, 120), pay.amount, pay.payCond || '']);
  const { rows: [due] } = await client.query(
    `SELECT count(*)::int AS n, COALESCE(SUM(mprem_nt), 0)::bigint AS amt
       FROM ao_plyedr_prem WHERE id = ANY($1::bigint[]) AND frcvpay = 'N'`, [pay.ledgerIds]);
  if (due.n !== pay.ledgerIds.length || Number(due.amt) !== Number(pay.amount)) {
    return { rcvNo, applied: false, reason: `入帳 ${pay.amount} 元與應收 ${due.amt} 元不符，已列暫收待沖銷` };
  }
  const { rows: policies } = await client.query(
    `UPDATE ao_plyedr_prem SET frcvpay = 'P', dpay = $2, ipay = $3, fpay_cond = $4
      WHERE id = ANY($1::bigint[]) RETURNING ipolicy1`, [pay.ledgerIds, pay.day, rcvNo, pay.payCond || '']);
  // 佣金改已收費（實收實付）；失敗不影響收費（之後依帳款檔重建時會帶入）
  await client.query('SAVEPOINT comm_rcv');
  try {
    await C.markReceived(client, pay.ledgerIds, rcvNo, pay.day);
    await client.query('RELEASE SAVEPOINT comm_rcv');
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT comm_rcv');
    console.error('佣金收費註記失敗（收費照常）', e.message);
  }
  const { rows: [bank] } = await client.query('SELECT bank_code FROM bank_accounts WHERE is_default AND active LIMIT 1');
  if (!bank) throw new DbError(500, '請先在 bank_accounts 設定預設收費帳戶（is_default = true）');
  const summary = `保費收款 ${policies.map((x) => String(x.ipolicy1).trim()).join('、')}`.slice(0, 100);
  const { rows: [txn] } = await client.query(
    `INSERT INTO bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, suspense_id)
     VALUES ($1, $2, 'D', $3, $4, $5, $6, $7) RETURNING id`,
    [pay.day, bank.bank_code, pay.amount, summary, rcvNo, pay.payCond || '', sus.id]);
  await client.query(
    `UPDATE prem_suspense SET status = '已沖銷', matched_at = now(), bank_txn_id = $2 WHERE id = $1`, [sus.id, txn.id]);
  return { rcvNo, applied: true };
}

function memReceiveAndApply(pay) {
  mem.suspense = mem.suspense || [];
  mem.bankTxn = mem.bankTxn || [];
  const rcvNo = L.policyNoOf(pay.day, memNextSeq('R', pay.day), 'R');
  const sus = { id: mem.suspense.length + 1, rcv_no: rcvNo, rcv_date: pay.day, source: pay.source, ref_no: pay.refNo || '', payer: pay.payer || '',
    amount: pay.amount, pay_cond: pay.payCond || '', status: '未沖銷', bank_txn_id: null, created_at: new Date().toISOString() };
  mem.suspense.push(sus);
  const rows = mem.ledger.filter((r) => pay.ledgerIds.includes(r.id) && r.frcvpay === 'N');
  const due = rows.reduce((t, r) => t + Number(r.mprem_nt), 0);
  if (rows.length !== pay.ledgerIds.length || due !== Number(pay.amount)) {
    return { rcvNo, applied: false, reason: `入帳 ${pay.amount} 元與應收 ${due} 元不符，已列暫收待沖銷` };
  }
  rows.forEach((r) => Object.assign(r, { frcvpay: 'P', dpay: pay.day, ipay: rcvNo, fpay_cond: pay.payCond || '' }));
  const txn = { id: mem.bankTxn.length + 1, txn_date: pay.day, bank_code: 'B001', dc: 'D', amount: pay.amount,
    summary: `保費收款 ${rows.map((r) => r.ipolicy1).join('、')}`, ref_no: rcvNo, pay_cond: pay.payCond || '', suspense_id: sus.id, voucher_no: null };
  mem.bankTxn.push(txn);
  Object.assign(sus, { status: '已沖銷', bank_txn_id: txn.id, matched_at: new Date().toISOString() });
  return { rcvNo, applied: true };
}

/** 住火確認繳費（模擬金流入帳）：已出單＋未繳費 → 入帳、沖銷；成功後報價單改已繳費 */
async function payPolicy(quoteNo, payCond) {
  const check = (q) => {
    if (!q || q.deleted_at) throw new DbError(404, '查無此報價單號');
    if (q.status1 !== '已出單' || !q.policy_no) throw new DbError(409, '需先出單才能繳費');
    if (q.status2 !== '未繳費') throw new DbError(409, `此保單繳費狀態為「${q.status2}」`);
  };
  if (!usingDb()) {
    const q = mem.quotes.get(quoteNo);
    check(q);
    const row = mem.ledger.find((r) => r.ipolicy1 === q.policy_no && r.ftype === 'P');
    if (!row || row.frcvpay !== 'N') throw new DbError(409, '帳款檔不是未收費狀態，無法繳費');
    const r = memReceiveAndApply({ day: taipeiToday(), source: 'fire-pay', refNo: quoteNo, payer: row.nassured, payCond,
      amount: Number(row.mprem_nt), ledgerIds: [row.id] });
    q.status2 = '已繳費';
    return { receiptNo: r.rcvNo, ledger: row, quote: q };
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const { rows: [q] } = await client.query(
      'SELECT * FROM quotes WHERE quote_no = $1 AND deleted_at IS NULL FOR UPDATE', [quoteNo]);
    check(q);
    const { rows: [row] } = await client.query(
      `SELECT id, nassured, mprem_nt FROM ao_plyedr_prem WHERE ipolicy1 = $1 AND ftype = 'P' AND frcvpay = 'N' FOR UPDATE`, [q.policy_no]);
    if (!row) throw new DbError(409, '帳款檔不是未收費狀態，無法繳費');
    const r = await receiveAndApply(client, { day: taipeiToday(), source: 'fire-pay', refNo: quoteNo, payer: row.nassured, payCond,
      amount: Number(row.mprem_nt), ledgerIds: [row.id] });
    if (!r.applied) throw new DbError(409, r.reason);
    const { rows: [ledger] } = await client.query('SELECT * FROM ao_plyedr_prem WHERE id = $1', [row.id]);
    const { rows: [quote] } = await client.query(
      `UPDATE quotes SET status2 = '已繳費', updated_at = now() WHERE quote_no = $1 RETURNING *`, [quoteNo]);
    await client.query('COMMIT');
    return { receiptNo: r.rcvNo, ledger, quote };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** 補建佣金帳款檔（/api/init 呼叫；可重複執行） */
async function backfillCommission() {
  if (!usingDb()) return null;
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const r = await C.backfill(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ═════════ 保單批改／退保／註銷 ═════════
const E = require('./endorse');

async function withTx(fn) {
  if (!usingDb()) throw new DbError(503, '批改需要資料庫');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const trimR = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' ? v.trimEnd() : v]));

/** 保單查詢（保單號碼／被保險人／經辦人） */
async function searchPolicies(kw) {
  if (!usingDb()) return [];
  const { rows } = await getPool().query(
    `SELECT x.*, (SELECT max(e.etype) FROM ao_endorse e WHERE e.ipolicy1 = x.ipolicy1 AND e.etype IN ('1', '5')) AS term
       FROM (SELECT rtrim(p.ipolicy1) AS ipolicy1, max(rtrim(p.nassured)) AS nassured,
                    min(p.dbegin) AS dbegin, max(p.dend) AS dend, min(p.dplyend) AS dplyend, max(rtrim(p.iofficer)) AS iofficer,
                    SUM(p.mprem_nt)::bigint AS net_prem, count(*)::int AS rows
               FROM ao_plyedr_prem p
              WHERE p.ipolicy1 IN (SELECT ipolicy1 FROM ao_plyedr_prem WHERE ipolicy1 ILIKE $1 OR nassured ILIKE $1 OR iofficer ILIKE $1)
              GROUP BY rtrim(p.ipolicy1)) x
      ORDER BY x.dplyend DESC, x.ipolicy1 DESC LIMIT 50`, [`%${kw}%`]);
  return rows.map((r) => ({ ...r, net_prem: Number(r.net_prem) }));
}

async function loadPolicy(client, ipolicy1, lock) {
  const { rows } = await client.query(
    `SELECT * FROM ao_plyedr_prem WHERE rtrim(ipolicy1) = $1 ORDER BY id ${lock ? 'FOR UPDATE' : ''}`, [ipolicy1]);
  if (!rows.length) throw new DbError(404, `查無保單 ${ipolicy1}`);
  const orig = rows.find((r) => r.ftype.trim() === 'P') || rows[0];
  const { rows: ends } = await client.query('SELECT * FROM ao_endorse WHERE ipolicy1 = $1 ORDER BY id', [ipolicy1]);
  const prefix = ipolicy1.slice(0, 2);
  const { rows: shortRates } = await client.query('SELECT months, pct FROM refund_short_rate WHERE prefix = $1 ORDER BY months', [prefix]);
  const { rows: [param] } = await client.query('SELECT * FROM refund_param WHERE prefix = $1', [prefix]);
  const { rows: [cl] } = await client.query(
    `SELECT count(*)::int AS n FROM ao_stl_close WHERE rtrim(ipolicy1) = $1 AND fstl = '1'`, [ipolicy1]);
  const net = rows.reduce((t, r) => t + Number(r.mprem_nt), 0);
  const positive = rows.filter((r) => Number(r.mprem_nt) > 0);
  const unpaid = positive.filter((r) => r.frcvpay.trim() === 'N');
  const paidCnt = positive.filter((r) => r.frcvpay.trim() === 'P').length;
  const terminated = ends.find((e) => ['1', '5'].includes(e.etype.trim()));
  return {
    ipolicy1, prefix, orig, rows, ends, net, shortRates, param: param || {}, claims: cl.n,
    payState: !unpaid.length ? 'paid' : !paidCnt ? 'unpaid' : 'mixed', unpaidAmt: unpaid.reduce((t, r) => t + Number(r.mprem_nt), 0),
    terminated: terminated ? terminated.etype.trim() : null,
  };
}

/** 保單內容：帳款（原保單＋批單）、批改紀錄、佣金、退費參數 */
async function getPolicyForEndorse(ipolicy1) {
  if (!usingDb()) throw new DbError(503, '批改需要資料庫');
  const client = await getPool().connect();
  try {
    const p = await loadPolicy(client, ipolicy1, false);
    const { rows: comm } = await client.query(
      `SELECT id, ledger_id, ftype, agent_type, rtrim(iofficer) AS iofficer, rtrim(ibroker) AS ibroker, mcommit_nt, fstatus, rtrim(igroup) AS igroup
         FROM ao_commit WHERE rtrim(ipolicy1) = $1 ORDER BY id`, [ipolicy1]).catch(() => ({ rows: [] }));
    return {
      ipolicy1, prefix: p.prefix, nassured: p.orig.nassured.trim(), aassured: p.orig.aassured.trim(), aassured_a: p.orig.aassured_a.trim(),
      dbegin: p.orig.dbegin, dend: p.orig.dend, iofficer: p.orig.iofficer.trim(), ibroker: p.orig.ibroker.trim(),
      net_prem: p.net, pay_state: p.payState, unpaid_amt: p.unpaidAmt, claims: p.claims, terminated: p.terminated,
      rows: p.rows.map((r) => ({ id: Number(r.id), iendorse: r.iendorse.trim(), ftype: r.ftype.trim(), dplyend: r.dplyend, mprem_nt: Number(r.mprem_nt),
        frcvpay: r.frcvpay.trim(), ipay: r.ipay.trim(), dpay: r.dpay, iacc: r.iacc.trim(), ircv_acc: r.ircv_acc.trim(), eprocess: r.eprocess.trim() })),
      endorsements: p.ends.map((e) => ({ ...trimR(e), id: Number(e.id), delta: Number(e.delta), prem_before: Number(e.prem_before) })),
      commissions: comm.map((c) => ({ ...trimR(c), id: Number(c.id), ledger_id: Number(c.ledger_id) })),
      short_rates: p.shortRates.map((r) => ({ months: r.months, pct: Number(r.pct) })), param: trimR(p.param),
    };
  } finally {
    client.release();
  }
}

/**
 * 檢查與試算（create 前也會再算一次）
 * x: { ipolicy1, etype, reason, effDate, delta, changes, memo }
 */
function planEndorse(p, x) {
  const today = taipeiToday();
  if (p.terminated) throw new DbError(409, `保單已${E.ETYPES[p.terminated]}，不能再批改`);
  const begin = p.orig.dbegin;
  const end = p.orig.dend;
  if (!begin || !end) throw new DbError(409, '保單沒有保險期間（始期／終期），無法批改');
  const plan = { etype: x.etype, reason: x.reason || '', effDate: x.effDate || today, delta: 0, method: '', note: '', settle: '' };
  const inPeriod = (d) => d >= begin && d <= end;
  switch (x.etype) {
    case 'N': {
      const ch = {};
      for (const k of ['nassured', 'aassured', 'aassured_a']) {
        if (x.changes && x.changes[k] != null && String(x.changes[k]).trim() !== p.orig[k].trim()) ch[k] = { from: p.orig[k].trim(), to: String(x.changes[k]).trim() };
      }
      if (!Object.keys(ch).length) throw new DbError(400, '沒有變更任何資料');
      if (ch.nassured && !ch.nassured.to) throw new DbError(400, '被保險人不可空白');
      plan.changes = ch;
      plan.method = 'NONE';
      plan.note = '批註：' + Object.keys(ch).map((k) => ({ nassured: '被保險人', aassured: '通訊地址', aassured_a: '戶籍地址' }[k])).join('、');
      return plan;
    }
    case 'E': {
      const d = Number(x.delta);
      if (!Number.isInteger(d) || d === 0) throw new DbError(400, '批改保費請輸入不為 0 的整數（加費正數、減費負數）');
      if (!inPeriod(plan.effDate)) throw new DbError(400, '批改生效日需在保險期間內');
      if (d < 0 && p.payState !== 'paid') throw new DbError(409, `保單還有未收保費 ${p.unpaidAmt} 元，請先收費再減費`);
      if (p.net + d < 0) throw new DbError(400, `減費後保費不可小於 0（目前淨保費 ${p.net}）`);
      Object.assign(plan, { delta: d, method: 'MANUAL', note: d > 0 ? `批改加費 ${d}` : `批改減費 ${-d}`, settle: d > 0 ? 'N' : 'F' });
      return plan;
    }
    case '1': {
      if (!['REQUEST', 'SCRAP', 'TRANSFER', 'INSURER'].includes(plan.reason)) throw new DbError(400, '請選退保原因');
      if (!inPeriod(plan.effDate)) throw new DbError(400, '退保終止日需在保險期間內');
      if (p.payState !== 'paid') throw new DbError(409, `保單還有未收保費 ${p.unpaidAmt} 元，請先收費再退保；全部未收費可改用「註銷」`);
      const r = E.calcRefund({ prefix: p.prefix, premium: p.net, begin, end, effDate: plan.effDate, etype: '1', reason: plan.reason,
        shortRates: p.shortRates, param: p.param });
      Object.assign(plan, { delta: -r.refund, method: r.method, note: r.note, settle: r.refund ? 'F' : '' });
      return plan;
    }
    case '5': {
      if (!['DUP', 'VOID'].includes(plan.reason)) throw new DbError(400, '請選註銷原因');
      if (p.claims) throw new DbError(409, `保單有 ${p.claims} 件理賠結案，不能註銷（請改用退保）`);
      if (p.payState === 'mixed') throw new DbError(409, `保單部分已收費、部分未收費（未收 ${p.unpaidAmt} 元），請先收費再註銷`);
      plan.effDate = begin;
      const r = E.calcRefund({ prefix: p.prefix, premium: p.net, begin, end, effDate: begin, etype: '5', reason: plan.reason });
      Object.assign(plan, { delta: -r.refund, method: r.method, note: r.note + (p.payState === 'unpaid' ? '（保單未收費：沖銷應收，不退費）' : ''),
        settle: p.payState === 'unpaid' ? 'X' : (r.refund ? 'F' : '') });
      return plan;
    }
    default:
      throw new DbError(400, '請選批改種類');
  }
}

async function quoteEndorse(x) {
  if (!usingDb()) throw new DbError(503, '批改需要資料庫');
  const client = await getPool().connect();
  try {
    const p = await loadPolicy(client, x.ipolicy1, false);
    const plan = planEndorse(p, x);
    return { ...plan, prem_before: p.net, prem_after: p.net + plan.delta, pay_state: p.payState };
  } finally {
    client.release();
  }
}

const ftypeOf = (etype) => ({ E: 'E', 1: '1', 5: '5' }[etype]);

/** 建立批改：寫批改紀錄；有保費異動時寫帳款檔批單列（＋佣金批單） */
async function createEndorse(x, user) {
  return withTx(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`endorse:${x.ipolicy1}`]);
    const p = await loadPolicy(client, x.ipolicy1, true);
    const plan = planEndorse(p, x);
    const today = taipeiToday();
    const { rows: [n] } = await client.query('SELECT count(*)::int AS n FROM ao_endorse WHERE ipolicy1 = $1', [x.ipolicy1]);
    const iendorse = `${x.ipolicy1}-${String(n.n + 1).padStart(2, '0')}`;
    let ledgerId = null;
    if (plan.etype === 'N') {
      const ch = plan.changes;
      for (const k of Object.keys(ch)) {
        await client.query(`UPDATE ao_plyedr_prem SET ${k} = $2 WHERE rtrim(ipolicy1) = $1`, [x.ipolicy1, ch[k].to]);
      }
    } else if (plan.delta !== 0 || plan.settle === 'X') {
      const o = p.orig;
      const cols = L.LEDGER_FIELDS.map((f) => f.name);
      const rec = Object.fromEntries(cols.map((c) => [c, o[c]]));
      Object.assign(rec, {
        iendorse, ftype: ftypeOf(plan.etype), dplyend: today, mprem: plan.delta, mprem_nt: plan.delta, mdiscount: 0, mdiscount_nt: 0,
        ipay: '', dpay: null, frcvpay: plan.settle === 'X' ? 'X' : plan.delta > 0 ? 'N' : 'F', fpay_cond: '', iacc: '', dacc: null,
        ircv_acc: '', drcv_acc: null, eprocess: `${E.ETYPES[plan.etype]}：${plan.note}`.slice(0, 60), puredplyend: o.dplyend,
        dcancel: ['1', '5'].includes(plan.etype) ? plan.effDate : null, ireceived: 0, mpartsum: 0, mcompensation_nt: 0,
      });
      const { rows: [ins] } = await client.query(
        `INSERT INTO ao_plyedr_prem (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
        cols.map((c) => rec[c]));
      ledgerId = ins.id;
      if (plan.settle === 'X') {
        // 註銷且全部未收費：原帳款與批單沖銷（不收也不退）
        await client.query(`UPDATE ao_plyedr_prem SET frcvpay = 'X', dcancel = $2 WHERE rtrim(ipolicy1) = $1 AND frcvpay = 'N'`, [x.ipolicy1, plan.effDate]);
      }
      await writeCommissionSafe(client, ledgerId);
    }
    const { rows: [e] } = await client.query(
      `INSERT INTO ao_endorse (iendorse, ipolicy1, etype, reason, eff_date, prem_before, delta, method, calc_note, memo, changes, ledger_id, settle, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
      [iendorse, x.ipolicy1, plan.etype, plan.reason, plan.effDate, p.net, plan.delta, plan.method, plan.note.slice(0, 200),
        String(x.memo || '').slice(0, 200), plan.changes ? JSON.stringify(plan.changes) : null, ledgerId, plan.settle, user || '']);
    return { ...trimR(e), id: Number(e.id), delta: Number(e.delta), prem_after: p.net + plan.delta };
  });
}

/** 批加保費收費（虛擬繳費，同住火繳費） */
async function payEndorse(ledgerId, payCond) {
  return withTx(async (client) => {
    const { rows: [row] } = await client.query(
      `SELECT id, ipolicy1, iendorse, nassured, mprem_nt FROM ao_plyedr_prem WHERE id = $1 AND ftype <> 'P' AND frcvpay = 'N' AND mprem_nt > 0 FOR UPDATE`, [ledgerId]);
    if (!row) throw new DbError(409, '這筆批單不是待收費的加費');
    const r = await receiveAndApply(client, { day: taipeiToday(), source: 'endorse-pay', refNo: row.iendorse.trim(), payer: row.nassured,
      payCond, amount: Number(row.mprem_nt), ledgerIds: [row.id] });
    if (!r.applied) throw new DbError(409, r.reason);
    return { receiptNo: r.rcvNo, iendorse: row.iendorse.trim() };
  });
}

module.exports = {
  exec, usingDb, loadRefData, saveQuote, getQuote, findLatest, listQuotes, deleteQuote, nextQuoteNo,
  issuePolicy, payPolicy, issueExternal, closeClaim, setClaimReserve, claimPayStatus, backfillCommission,
  searchPolicies, getPolicyForEndorse, quoteEndorse, createEndorse, payEndorse,
  loginAgent, loginCustomer,
};
