/**
 * 保單批改／退保／註銷（涵蓋帳款檔全部險種：住火 PF、強制險 CC、任意險 AC、旅平險 TA）
 *
 * 批改種類（帳款檔 ftype 依規格：E 批加、1 退保、5 註銷）
 *   E 批改加減費：承辦輸入加費（＋）或減費（－）
 *   N 批註（資料變更）：被保險人、地址，不影響保費（不寫帳款檔，只留批改紀錄）
 *   1 退保：依退保原因計算退費（見 calcRefund）
 *   5 註銷：自始無效（重複投保等），全額退費
 *
 * 收支註記 frcvpay（帳款檔規格：N 未收費、P 已收費、X 註銷、F 退保審過）
 *   加費 → N（待收費）
 *   退費且原保單已收費 → F（退保審過，待財會退費付款；退費後 P）
 *   註銷且保單全部未收費 → 原帳款與批單都 X（沖銷，不收也不退）
 *   減費、退保時保單還有未收費 → 不允許，請先收費（或改用註銷）
 */

const ETYPES = { E: '批改加減費', N: '批註（資料變更）', 1: '退保', 5: '註銷' };

/** 退保原因 → 計算方式 */
const REASONS = {
  REQUEST: '要保人申請退保',
  SCRAP: '報廢／繳銷牌照／失竊',
  TRANSFER: '過戶',
  INSURER: '保險公司終止',
  DUP: '重複投保（註銷）',
  VOID: '自始無效（註銷）',
};

const ENDORSE_SCHEMA = `
-- ═════════ 批改／退保／註銷 ═════════
-- 短期費率表：要保人申請退保、經過超過一個月時，依已經過月數（不滿一個月以一個月計）收取全年保費的百分比
CREATE TABLE IF NOT EXISTS refund_short_rate (
  prefix  VARCHAR(4) NOT NULL,       -- 險種（保單號碼字軌）
  months  INTEGER    NOT NULL,       -- 已經過月數（含）
  pct     NUMERIC(5,2) NOT NULL,     -- 按全年保險費百分比
  PRIMARY KEY (prefix, months)
);
-- 參考市場常見短期費率表（任意車險、火災保險）；可依公司報主管機關的費率表修改
INSERT INTO refund_short_rate (prefix, months, pct)
SELECT * FROM (VALUES
  ('AC', 1, 15), ('AC', 2, 25), ('AC', 3, 35), ('AC', 4, 45), ('AC', 5, 55), ('AC', 6, 65),
  ('AC', 7, 75), ('AC', 8, 80), ('AC', 9, 85), ('AC', 10, 90), ('AC', 11, 95), ('AC', 12, 100),
  ('PF', 1, 35), ('PF', 2, 45), ('PF', 3, 55), ('PF', 4, 65), ('PF', 5, 75), ('PF', 6, 80),
  ('PF', 7, 85), ('PF', 8, 90), ('PF', 9, 95), ('PF', 10, 100), ('PF', 11, 100), ('PF', 12, 100)
) AS x(prefix, months, pct)
WHERE NOT EXISTS (SELECT 1 FROM refund_short_rate);

-- 退費參數：deduct_amt 退費前先扣除的固定費用（強制險：業務費用＋健全本保險之費用，依強制險費率表說明，請依最新費率表確認）
--           no_refund_after_start 生效後不退費（旅平險）
CREATE TABLE IF NOT EXISTS refund_param (
  prefix                VARCHAR(4) PRIMARY KEY,
  deduct_amt            NUMERIC(10,2) NOT NULL DEFAULT 0,
  no_refund_after_start BOOLEAN NOT NULL DEFAULT false,
  note                  VARCHAR(100) NOT NULL DEFAULT ''
);
INSERT INTO refund_param (prefix, deduct_amt, no_refund_after_start, note) VALUES
  ('CC', 387.80, false, '強制險：扣除業務費用 381.94＋健全本保險之費用 5.86 後按日數比例退還（請依最新費率表確認）'),
  ('TA', 0, true, '旅平險：生效後不退費；生效前可註銷全額退費'),
  ('AC', 0, false, ''),
  ('PF', 0, false, '')
ON CONFLICT (prefix) DO NOTHING;

-- 批改紀錄
CREATE TABLE IF NOT EXISTS ao_endorse (
  id           BIGSERIAL    PRIMARY KEY,
  iendorse     VARCHAR(20)  NOT NULL UNIQUE,          -- 批單號碼：保單號碼-序號
  ipolicy1     VARCHAR(20)  NOT NULL,
  etype        CHAR(1)      NOT NULL,                 -- E 批改加減費 / N 批註 / 1 退保 / 5 註銷
  reason       VARCHAR(10)  NOT NULL DEFAULT '',
  eff_date     DATE         NOT NULL,                 -- 批改生效日／退保終止日
  prem_before  NUMERIC(14,0) NOT NULL DEFAULT 0,      -- 批改前淨保費
  delta        NUMERIC(14,0) NOT NULL DEFAULT 0,      -- 加費（＋）／退費（－）
  method       VARCHAR(10)  NOT NULL DEFAULT '',      -- MANUAL / PRORATA / SHORT / FULL / NONE
  calc_note    VARCHAR(200) NOT NULL DEFAULT '',
  memo         VARCHAR(200) NOT NULL DEFAULT '',
  changes      JSONB,                                 -- 批註：{ 欄位: { from, to } }
  ledger_id    BIGINT,                                -- 寫入帳款檔的批單列
  settle       CHAR(1)      NOT NULL DEFAULT '',      -- N 待收 / F 待退費 / X 沖銷 / ''
  created_by   VARCHAR(10)  NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ao_endorse_x1 ON ao_endorse (ipolicy1);
`;

const DAY = 86400000;
const fmt2 = (n) => String(Math.round(n * 100) / 100);
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** 已經過月數（不滿一個月以一個月計，最少 1） */
function monthsElapsed(start, until) {
  const [y1, m1, d1] = start.split('-').map(Number);
  const [y2, m2, d2] = until.split('-').map(Number);
  let m = (y2 - y1) * 12 + (m2 - m1);
  if (d2 > d1) m += 1;
  return Math.max(1, m);
}

/**
 * 退費試算（純函式）
 * p: { prefix, premium（目前淨保費）, begin, end, effDate, etype: '1'|'5', reason, shortRates: [{months, pct}], param: {deduct_amt, no_refund_after_start} }
 * 規則：
 *   註銷 → 全額退費
 *   旅平險（生效後不退費）：終止日 ≦ 始期 → 全額；之後 → 不退費
 *   強制險 → 扣除固定費用後按日數比例（依法規）
 *   報廢／繳銷牌照／失竊、保險公司終止 → 按日數比例
 *   要保人申請（含過戶）：經過 ≦ 30 天 → 按日數比例；超過 → 短期費率表（沒有表的險種按日數比例）
 * 回傳 { refund（正數）, method, note }
 */
function calcRefund(p) {
  const premium = Math.round(Number(p.premium) || 0);
  const total = Math.max(1, days(p.begin, p.end));
  const used = Math.min(total, Math.max(0, days(p.begin, p.effDate)));
  const remain = total - used;
  const param = p.param || {};
  if (p.etype === '5') return { refund: premium, method: 'FULL', note: `註銷（${REASONS[p.reason] || '自始無效'}）全額退費` };
  if (param.no_refund_after_start) {
    if (used <= 0) return { refund: premium, method: 'FULL', note: '保險尚未生效，全額退費' };
    return { refund: 0, method: 'NONE', note: '已生效，依約不退費' };
  }
  const prorata = (base, why) => ({
    refund: Math.max(0, Math.round((base * remain) / total)),
    method: 'PRORATA',
    note: `${why}：${base === premium ? premium : `（保費 ${premium} − 固定費用 ${fmt2(premium - base)}）${fmt2(base)}`} × 未到期 ${remain} 天 ÷ ${total} 天`,
  });
  const deduct = Number(param.deduct_amt) || 0;
  if (deduct > 0) return prorata(Math.max(0, Math.round((premium - deduct) * 100) / 100), '強制險扣除業務費用與健全費用後按日數比例');
  if (['SCRAP', 'INSURER'].includes(p.reason)) return prorata(premium, `${REASONS[p.reason]}按日數比例`);
  if (used <= 30) return prorata(premium, '經過 30 天以內按日數比例');
  const rates = (p.shortRates || []).slice().sort((a, b) => a.months - b.months);
  if (!rates.length) return prorata(premium, '無短期費率表，按日數比例');
  const m = monthsElapsed(p.begin, p.effDate);
  const hit = rates.find((r) => m <= r.months) || rates[rates.length - 1];
  const pct = Number(hit.pct);
  return { refund: Math.max(0, Math.round((premium * (100 - pct)) / 100)), method: 'SHORT',
    note: `短期費率：已經過 ${m} 個月收 ${pct}%，退 ${premium} × ${100 - pct}%` };
}

module.exports = { ETYPES, REASONS, ENDORSE_SCHEMA, calcRefund, monthsElapsed };
