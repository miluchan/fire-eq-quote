/**
 * API 處理邏輯（Vercel Functions 與本機 server.js 共用）
 * 每個 handler 收 { method, query, body }，回傳 { status, data }
 */
const db = require('./db');
const P = require('./premium');
const SCHEMA = require('./schema');
const { buildSeedSql } = require('./seed');
const { LEDGER_FIELDS, EXT_KINDS, toIsoDate, buildPolicyLedger, buildExternalLedger } = require('./ledger');
const crypto = require('crypto');
const A = require('./auth');
const { CLAIM_KINDS } = require('./claims');

// 參考資料快取：Serverless 實例存活期間沿用，60 秒後重新讀 DB（改費率後最多 1 分鐘生效）
let cache = null;
let cachedAt = 0;
async function getRef() {
  if (!cache || Date.now() - cachedAt > 60000) {
    const raw = await db.loadRefData();
    cache = { raw, ref: P.buildRef(raw) };
    cachedAt = Date.now();
  }
  return cache;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const ok = (data) => ({ status: 200, data });

/** 需登入；staffOnly = 只限業代（公司業代、保經業代） */
function requireUser(headers, staffOnly) {
  const u = A.currentUser(headers);
  if (!u) throw new HttpError(401, '請先登入');
  if (staffOnly && u.t === 'C') throw new HttpError(403, '此功能限業代使用');
  return u;
}
const need = (method, allowed) => {
  if (!allowed.includes(method)) throw new HttpError(405, `不支援 ${method}`);
};

/** 由前端表單組成計算輸入 */
function toCalcInput(b) {
  const months = b.periodStart && b.periodEnd ? P.monthsBetween(b.periodStart, b.periodEnd) : Number(b.periodMonths) || 12;
  return {
    zip: b.locationZip,
    totalFloors: b.totalFloors,
    areaPing: b.areaPing,
    structureCode: b.structureCode,
    roofCode: b.roofCode,
    gradeCode: b.gradeCode,
    decorationPerPing: b.decorationPerPing,
    buildingSumWan: b.buildingSumWan,
    movableAddWan: b.movableAddWan,
    planCode: b.planCode || 'HF',
    propSumWan: b.propSumWan,
    eqAlready: Boolean(b.eqAlready),
    coverages: b.coverages || {},
    periodMonths: months,
  };
}

/** 身分證 / 新舊式居留證 / 統一編號 檢核 */
function validId(v) {
  v = String(v || '').toUpperCase();
  if (/^\d{8}$/.test(v)) {
    const w = [1, 2, 1, 2, 1, 2, 4, 1];
    let sum = 0;
    for (let i = 0; i < 8; i++) { const p = Number(v[i]) * w[i]; sum += Math.floor(p / 10) + (p % 10); }
    return sum % 5 === 0 || (v[6] === '7' && (sum + 1) % 5 === 0);
  }
  if (!/^[A-Z][12890A-D]\d{8}$/.test(v)) return false;
  const letters = 'ABCDEFGHJKLMNPQRSTUVXYWZIO';
  const code = letters.indexOf(v[0]) + 10;
  const second = /[A-D]/.test(v[1]) ? (letters.indexOf(v[1]) + 10) % 10 : Number(v[1]);
  const digits = [Math.floor(code / 10), code % 10, second, ...v.slice(2).split('').map(Number)];
  const w = [1, 9, 8, 7, 6, 5, 4, 3, 2, 1, 1];
  return digits.reduce((s2, d, i) => s2 + d * w[i], 0) % 10 === 0;
}

/** 儲存報價單：只檢查最基本欄位；確認要保：要保書全部必填 */
function validate(b, action) {
  const errs = [];
  if (!b.applicant?.name) errs.push('要保人姓名');
  if (!b.periodStart || !b.periodEnd) errs.push('保險期間');
  if (action === 'confirm') {
    if (!b.insured?.name) errs.push('被保險人姓名');
    if (!validId(b.insured?.id_no)) errs.push('被保險人身分證統編');
    if (!validId(b.applicant?.id_no)) errs.push('要保人身分證統編');
    for (const [who, label] of [['insured', '被保險人'], ['applicant', '要保人']]) {
      const bd = b[who]?.birthday;
      if (bd && !/^\d{7}$/.test(bd)) errs.push(`${label}生日格式(CYYMMDD)`);
    }
    if (!b.propertyAddr) errs.push('標的物地址');
    if (!b.mailAddr) errs.push('通訊地址');
  }
  return errs;
}

const handlers = {
  async health() {
    return ok({ ok: true, db: db.usingDb() ? 'neon' : 'memory' });
  },

  async refdata({ method }) {
    need(method, ['GET']);
    return ok({ ...(await getRef()).raw, ledgerFields: LEDGER_FIELDS });
  },

  async suggest({ method, body }) {
    need(method, ['POST']);
    const { ref } = await getRef();
    return ok(P.suggest(ref, toCalcInput(body)));
  },

  async calc({ method, body }) {
    need(method, ['POST']);
    const { ref } = await getRef();
    return ok(P.calcAny(ref, toCalcInput(body)));
  },

  async quotes({ method, query, body, headers }) {
    need(method, ['GET', 'POST', 'DELETE']);
    const user = requireUser(headers);
    if (method === 'GET' && !query.no && user.t === 'C') throw new HttpError(403, '此功能限業代使用');

    if (method === 'GET') {
      if (query.q) { // 載入前期資料
        const row = await db.findLatest(String(query.q).trim().toUpperCase());
        if (!row) throw new HttpError(404, '查無前期資料');
        return ok(row);
      }
      if (query.no) {
        const row = await db.getQuote(String(query.no));
        if (!row) throw new HttpError(404, '查無此報價單號');
        return ok(row);
      }
      return ok(await db.listQuotes({ kw: query.kw || '', status1: query.status1 || '', status2: query.status2 || '' }));
    }

    if (method === 'DELETE') {
      const row = await db.getQuote(String(query.no || ''));
      if (!row) throw new HttpError(404, '查無此報價單號');
      if (row.policy_no || row.status1 === '已出單') throw new HttpError(409, '已出單的報價單不可刪除');
      await db.deleteQuote(row.quote_no);
      return ok({ ok: true });
    }

    // POST：action = save（儲存報價單）/ confirm（確認要保）
    const b = body;
    const action = b.action === 'confirm' ? 'confirm' : 'save';
    const existing = b.quoteNo ? await db.getQuote(b.quoteNo) : null;
    if (b.quoteNo && !existing) throw new HttpError(404, '查無此報價單號（可能已刪除）');
    // 報價中、已要保（尚未出單）都可修改；已要保修改後按「儲存」會回到報價中，需重新確認要保
    if (existing && (existing.policy_no || existing.status1 === '已出單')) {
      throw new HttpError(409, '已出單的報價單不可修改');
    }
    const errs = validate(b, action);
    if (errs.length) throw new HttpError(400, `請確認：${errs.join('、')}`);

    const { ref } = await getRef();
    const input = toCalcInput(b);
    const c = P.calcAny(ref, input); // 伺服器端重算，不信任前端金額
    const isFire = c.kind === 'FIRE';
    const saved = await db.saveQuote({
      quote_no: existing?.quote_no || null,
      prev_quote_no: b.prevQuoteNo,
      plan_code: c.planCode,
      status1: action === 'confirm' ? '已要保' : '報價中',
      status2: existing?.status2 || '未繳費',
      confirmed_at: action === 'confirm' ? new Date().toISOString() : null,
      location_zip: b.locationZip,
      total_floors: b.totalFloors || null,
      area_ping: b.areaPing || null,
      build_year: b.buildYear || null,
      structure_code: b.structureCode,
      roof_code: b.roofCode,
      grade_code: b.gradeCode,
      decoration_per_ping: isFire ? b.decorationPerPing || 0 : 0,
      building_sum: isFire ? c.buildingSum : 0,
      movable_auto_sum: isFire ? c.movableAutoSum : 0,
      movable_add_sum: isFire ? c.movableAddSum : 0,
      prop_sum: isFire ? 0 : c.propSum,
      eq_already: isFire ? false : c.eqAlready,
      coverages: isFire ? null : c.selections,
      lines: c.lines,
      eq_sum: c.eqSum,
      fire_premium: c.firePremium,
      eq_premium: c.eqPremium,
      home_premium: c.homePremium,
      total_premium: c.totalPremium,
      calc_detail: c.detail,
      insured: { ...b.insured, id_no: String(b.insured?.id_no || '').toUpperCase() },
      applicant: { ...b.applicant, id_no: String(b.applicant?.id_no || '').toUpperCase() },
      property_zip: b.propertyZip,
      property_addr: b.propertyAddr,
      mail_zip: b.mailZip,
      mail_addr: b.mailAddr,
      period_start: b.periodStart,
      period_end: b.periodEnd,
      period_months: input.periodMonths,
      mortgagee_bank: b.mortgageeBank,
      mortgagee_name: b.mortgageeName,
    });
    return ok({ quote: saved, calc: c });
  },

  /**
   * 確認出單：已要保 → 寫入 ao_plyedr_prem、報價單改已出單
   * 確認繳費（虛擬）：{ action:'pay', quoteNo, payCond: 1 現金 / 2 開票 / 3 匯款 }
   */
  async issue({ method, body, headers }) {
    need(method, ['POST']);
    const user = requireUser(headers);
    if (!body.quoteNo) throw new HttpError(400, '請先儲存並確認要保');
    if (body.action === 'pay') {
      const payCond = String(body.payCond || '');
      if (!['1', '2', '3'].includes(payCond)) throw new HttpError(400, '請選擇付款方式');
      return ok(await db.payPolicy(String(body.quoteNo), payCond));
    }
    const { ref } = await getRef();
    const officer = A.officerOf(user); // 網投客戶 ec9999；業代寫使用代號；保經業代另寫 ibroker
    const r = await db.issuePolicy(String(body.quoteNo),
      (q, policyNo, day) => ({ ...buildPolicyLedger(q, policyNo, day, ref.zips), ...officer }));
    return ok(r);
  },

  /**
   * 外部系統出單 POST /api/external（伺服器對伺服器，需 x-api-key = 環境變數 LEDGER_API_KEY）
   * body: { source, extRef, insuredName, mailAddr?, paid, items: [{ kind:'CC'|'AC', premium, start, end }] }
   */
  async external({ method, body, headers }) {
    need(method, ['POST']);
    const expected = process.env.LEDGER_API_KEY || '';
    if (!expected) throw new HttpError(503, '伺服器未設定 LEDGER_API_KEY，暫停受理外部出單');
    const given = Buffer.from(String(headers['x-api-key'] || ''));
    const want = Buffer.from(expected);
    const keyOk = given.length === want.length && crypto.timingSafeEqual(given, want);
    if (!keyOk) throw new HttpError(401, 'API 金鑰錯誤');

    // 汽車險理賠結案 → 理賠帳款檔 ao_stl_close／ao_stl_close_dtl
    // { type:'claim-close', claimNo, policyNo, description, items:[{kind:'CC'|'AC', amount}] }
    if (body.type === 'claim-close') {
      const claimNo = String(body.claimNo || '').trim();
      if (!claimNo || claimNo.length > 20) throw new HttpError(400, '缺少受理號碼 claimNo（最多 20 碼）');
      const policyNo = String(body.policyNo || '').trim();
      if (policyNo.length > 20) throw new HttpError(400, '保單號碼最多 20 碼');
      const list = Array.isArray(body.items) ? body.items : [];
      const seen = new Set();
      const citems = [];
      for (const it of list) {
        const kind = String(it.kind || '');
        if (!CLAIM_KINDS[kind]) throw new HttpError(400, `不支援的險類 ${kind}`);
        if (seen.has(kind)) throw new HttpError(400, `險類 ${kind} 重複`);
        seen.add(kind);
        const amount = Math.round(Number(it.amount));
        if (!Number.isFinite(amount) || amount < 0 || amount > 999999999) throw new HttpError(400, `${kind} 金額錯誤`);
        citems.push({ kind, amount });
      }
      if (!citems.some((x) => x.amount > 0)) throw new HttpError(400, '決算金額合計需大於 0');
      const r = await db.closeClaim({ claimNo, policyNo, description: body.description, items: citems });
      return ok({ ok: true, ...r });
    }

    // 未決賠款（理賠系統「預估確立」／註銷立案）：
    // { type:'claim-reserve', claimNo, policyNo, description, reportDate(YYYY-MM-DD), void?, items:[{kind:'CC'|'AC', amount}] }
    if (body.type === 'claim-reserve') {
      const claimNo = String(body.claimNo || '').trim();
      if (!claimNo || claimNo.length > 20) throw new HttpError(400, '缺少受理號碼 claimNo（最多 20 碼）');
      const items = [];
      if (!body.void) {
        const seen = new Set();
        for (const it of Array.isArray(body.items) ? body.items : []) {
          const kind = String(it.kind || '');
          if (!CLAIM_KINDS[kind]) throw new HttpError(400, `不支援的險類 ${kind}`);
          if (seen.has(kind)) throw new HttpError(400, `險類 ${kind} 重複`);
          seen.add(kind);
          const amount = Math.round(Number(it.amount));
          if (!Number.isFinite(amount) || amount < 0 || amount > 999999999) throw new HttpError(400, `${kind} 金額錯誤`);
          items.push({ kind, amount });
        }
        if (!items.length) throw new HttpError(400, '缺少預估金額');
      }
      const rd = /^\d{4}-\d{2}-\d{2}$/.test(String(body.reportDate || '')) ? body.reportDate : null;
      return ok(await db.setClaimReserve({ claimNo, policyNo: String(body.policyNo || '').trim().slice(0, 20),
        description: body.description, reportDate: rd, void: Boolean(body.void), items }));
    }

    // 理賠付款狀況（財會系統理賠付款）：{ type:'claim-status', iclose:['SC…', …] } → { ok, status: { SC…: {...} } }
    if (body.type === 'claim-status') {
      const list = (Array.isArray(body.iclose) ? body.iclose : []).map((x) => String(x || '').trim()).filter((x) => x && x.length <= 20);
      if (!list.length) throw new HttpError(400, '缺少賠款號碼 iclose');
      if (list.length > 100) throw new HttpError(400, '一次最多查 100 筆');
      return ok({ ok: true, status: await db.claimPayStatus([...new Set(list)]) });
    }

    const source = String(body.source || '').trim();
    const extRef = String(body.extRef || '').trim();
    if (!/^[a-z0-9-]{2,20}$/.test(source)) throw new HttpError(400, 'source 格式錯誤');
    if (!extRef || extRef.length > 40) throw new HttpError(400, '缺少來源單號 extRef');
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) throw new HttpError(400, '沒有要出單的保單');
    const kinds = new Set();
    for (const it of items) {
      if (!EXT_KINDS[it.kind]) throw new HttpError(400, `不支援的保單字軌：${it.kind}`);
      if (kinds.has(it.kind)) throw new HttpError(400, `保單字軌重複：${it.kind}`);
      kinds.add(it.kind);
      if (!(Number(it.premium) > 0)) throw new HttpError(400, `${it.kind} 保費需大於 0`);
      if (!toIsoDate(it.start) || !toIsoDate(it.end)) throw new HttpError(400, `${it.kind} 保險期間格式錯誤`);
    }
    // 網投付款方式 → 帳款檔付款狀況 fpay_cond
    const PAY_COND = { cash: '1', check: '2', bank: '3', card: '4', jkopay: '5' };
    // 出單時帳款一律先未收費；已線上繳費者在同一交易內：金流入帳 → 暫收 → 沖銷 → 壓已收費、立銀行存款檔
    const info = { insuredName: body.insuredName, mailAddr: body.mailAddr, paid: false };
    // paidDate：實際繳費日（例：旅遊網投先繳費、之後才出單），不可晚於今天；未給則為出單日
    let paidDay = null;
    if (body.paid && body.paidDate) {
      paidDay = toIsoDate(body.paidDate);
      const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      if (!paidDay || paidDay > today) throw new HttpError(400, 'paidDate 格式錯誤或晚於今天');
    }
    const payment = body.paid ? { payCond: PAY_COND[body.payMethod] || '', payer: body.insuredName, day: paidDay } : null;
    // 從 Menu 進入網投的業代會帶代碼憑證；沒有或無效 → 網投 ec9999
    const agent = A.verifySso(body.agentToken);
    // requireAgent：業代專用系統（汽車險 B2B）出單一定要有公司業代／保經業代的有效憑證
    if (body.requireAgent && (!agent || agent.t === 'C')) {
      throw new HttpError(401, '業代登入憑證無效或已逾時，請由產險系統選單重新進入');
    }
    const officer = A.officerOf(agent);
    const r = await db.issueExternal({ source, extRef, items, payment },
      (it, policyNo, day) => ({ ...buildExternalLedger(it, policyNo, day, info), ...officer }));
    return ok({ ok: true, ...r });
  },

  /**
   * 保單批改 /api/endorse（限公司業代）
   * GET  ?search=關鍵字            保單查詢（保單號碼／被保險人／經辦人）
   * GET  ?policy=保單號碼          保單內容（帳款、批改紀錄、佣金、退費參數）
   * POST { action:'quote', ipolicy1, etype, reason, effDate, delta, changes }   試算
   * POST { action:'create', … , memo }                                         建立批改
   * POST { action:'pay', ledgerId, payCond }                                  批加保費收費
   * etype：E 批改加減費、N 批註、1 退保、5 註銷
   */
  async endorse({ method, query, body, headers }) {
    need(method, ['GET', 'POST']);
    const u = requireUser(headers);
    if (u.t !== 'E') throw new HttpError(403, '保單批改限公司業代使用');
    const pol = (v) => {
      const s = String(v || '').trim().toUpperCase();
      if (!/^[A-Z]{2}\d{11}$/.test(s)) throw new HttpError(400, '保單號碼格式錯誤');
      return s;
    };
    if (method === 'GET') {
      if (query.policy) return ok(await db.getPolicyForEndorse(pol(query.policy)));
      const kw = String(query.search || '').trim().slice(0, 40);
      if (kw.length < 2) throw new HttpError(400, '請輸入至少 2 個字');
      return ok(await db.searchPolicies(kw));
    }
    if (body.action === 'pay') {
      const payCond = String(body.payCond || '');
      if (!['1', '2', '3'].includes(payCond)) throw new HttpError(400, '請選擇付款方式');
      return ok(await db.payEndorse(Number(body.ledgerId), payCond));
    }
    const x = {
      ipolicy1: pol(body.ipolicy1), etype: String(body.etype || ''), reason: String(body.reason || ''),
      effDate: body.effDate ? toIsoDate(body.effDate) : null, delta: Number(body.delta || 0), memo: String(body.memo || '').slice(0, 200),
      changes: body.changes && typeof body.changes === 'object' ? {
        nassured: body.changes.nassured == null ? null : String(body.changes.nassured).slice(0, 120),
        aassured: body.changes.aassured == null ? null : String(body.changes.aassured).slice(0, 50),
        aassured_a: body.changes.aassured_a == null ? null : String(body.changes.aassured_a).slice(0, 50),
      } : null,
    };
    if (body.effDate && !x.effDate) throw new HttpError(400, '日期格式錯誤（民國 7 碼）');
    if (body.action === 'quote') return ok(await db.quoteEndorse(x));
    if (body.action === 'create') return ok(await db.createEndorse(x, u.c));
    throw new HttpError(400, '不支援的動作');
  },

  /**
   * 登入 /api/auth
   * GET  ?captcha=1                 機器人驗證碼（圖片＋憑證）
   * GET  ?me=1                      目前登入者（未登入 401）
   * GET  ?sso=1                     跨系統代碼憑證（Menu 帶到汽車險網投）
   * GET  ?verify=憑證               其他系統驗證憑證 → 登入者身份（不需登入）
   * POST { action:'login', type, code, password, captcha, captchaToken }
   * POST { action:'logout' }
   */
  async auth({ method, query, body, headers }) {
    need(method, ['GET', 'POST']);
    const me = (u) => ({ type: u.t, typeName: A.USER_TYPES[u.t], code: u.c, name: u.n || '' });
    if (method === 'GET') {
      if (query.captcha) return ok(A.newCaptcha());
      // 其他系統（旅遊險、理賠）驗證從選單帶過去的憑證，取得登入者身份（統一由住火系統登入）
      if (query.verify) {
        const u = A.verifySso(String(query.verify));
        if (!u) throw new HttpError(401, '登入憑證無效或已逾時，請由產險系統選單重新進入');
        return ok({ type: u.t, typeName: A.USER_TYPES[u.t], code: u.c, exp: u.exp });
      }
      const u = requireUser(headers);
      if (query.sso) return ok({ token: A.ssoToken(u) });
      return ok(me(u));
    }
    if (body.action === 'logout') return { status: 200, data: { ok: true }, headers: { 'Set-Cookie': A.clearCookie(headers) } };
    if (body.action !== 'login') throw new HttpError(400, '不支援的動作');

    const type = String(body.type || '');
    const code = String(body.code || '').trim().toUpperCase();
    const password = String(body.password || '').trim();
    if (!A.USER_TYPES[type]) throw new HttpError(400, '請選擇身份別');
    if (!A.checkCaptcha(body.captchaToken, String(body.captcha || '').trim())) throw new HttpError(400, '驗證碼錯誤或已逾時，請重新輸入');
    let r;
    if (type === 'C') {
      if (!/^[A-Z][0-9A-D]$/.test(code) || !/^\d{8}$/.test(password) || !validId(code + password)) {
        throw new HttpError(401, '身分證號碼錯誤：使用代號請輸入前 2 碼、密碼請輸入後 8 碼');
      }
      r = await db.loginCustomer(code, A.idHmac(code + password));
    } else {
      if (!/^[A-Z0-9]{6}$/.test(code)) throw new HttpError(400, '使用代號為 6 碼英數字');
      if (password.length !== 8) throw new HttpError(400, '密碼為 8 碼');
      r = await db.loginAgent(type, code, password);
    }
    if (r.error) throw new HttpError(401, r.error);
    const u = { t: r.user.user_type, c: r.user.user_code, n: r.user.user_name };
    return { status: 200, data: { ok: true, user: me(u) }, headers: { 'Set-Cookie': A.sessionCookie(r.user, headers) } };
  },

  /**
   * 建立／更新資料表＋寫入種子資料：瀏覽器開 /api/init
   * 可重複執行、不會刪除資料；費率類資料若已存在不覆蓋（保留在 DB 調整過的費率）
   * 每次部署新版（資料表有變動）後執行一次即可
   */
  async init() {
    if (!db.usingDb()) throw new HttpError(400, '尚未設定 DATABASE_URL：請先在 Neon 資料庫頁按 Connect to Project 連到此 Vercel 專案，並 Redeploy');
    await db.exec(SCHEMA);
    await db.exec(buildSeedSql());
    cache = null;
    const commission = await db.backfillCommission(); // 已出單的保單補建佣金帳款檔
    const r = await db.exec(`SELECT
      (SELECT count(*) FROM zip_codes)::int AS zips,
      (SELECT count(*) FROM plans)::int AS plans,
      (SELECT count(*) FROM coverages)::int AS coverages,
      (SELECT count(*) FROM coverage_premiums)::int AS coverage_premiums,
      (SELECT count(*) FROM quotes WHERE deleted_at IS NULL)::int AS quotes,
      (SELECT count(*) FROM ao_plyedr_prem)::int AS ao_plyedr_prem,
      (SELECT count(*) FROM gl_voucher)::int AS gl_voucher,
      (SELECT count(*) FROM ao_commit)::int AS ao_commit`);
    return ok({ ok: true, message: '✔ 資料表建立／更新完成、種子資料寫入完成', counts: r.rows[0],
      commission: { checked: commission.checked, created: commission.created, recalculated: commission.recalculated, skipped: commission.skipped.slice(0, 20) } });
  },
};

/** 統一執行並轉成 HTTP 回應 */
async function run(name, { method, query = {}, body = {}, headers = {} }) {
  try {
    const h = handlers[name];
    if (!h) throw new HttpError(404, 'API not found');
    return await h({ method, query, body: body || {}, headers: headers || {} });
  } catch (e) {
    if (e.status) return { status: e.status, data: { error: e.message } }; // 含 auth 的 503（未設定金鑰）
    if (e.code) { // PostgreSQL 錯誤
      console.error(e);
      return { status: 500, data: { error: `資料庫錯誤：${e.message}` } };
    }
    // 計算引擎的輸入檢核錯誤（如「請輸入總樓層數」）
    return { status: 400, data: { error: e.message || '系統錯誤' } };
  }
}

/** Vercel Function 包裝 */
function vercel(name) {
  return async (req, res) => {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
    const r = await run(name, { method: req.method, query: req.query || {}, body, headers: req.headers || {} });
    res.setHeader('Cache-Control', 'no-store');
    for (const [k, v] of Object.entries(r.headers || {})) res.setHeader(k, v);
    res.status(r.status).json(r.data);
  };
}

module.exports = { run, vercel };
