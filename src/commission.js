/**
 * 佣金帳款檔（規格：佣金檔 ao_officer_commit → 本系統表名 ao_commit；佣金明細檔 ao_commit_detail → ao_commit_dtl）
 * 出單寫入帳款檔 ao_plyedr_prem 時，同一筆交易寫入佣金帳款檔（四支投保程式都經過住火系統出單 API）
 *
 * 規則
 * - 身分別：iofficer = ec9999（網投 B2C）→ 無佣金，不建檔；ibroker 有值 → 保經（B）；其餘 → 公司業代（E）
 * - 保經：佣金帳款檔的經紀人＝保經代號（保經業代檔 comm_broker_agent 依業代代號查保經代號；查不到沿用帳款檔 ibroker）
 * - 計佣保費＝出單保費（＝實收保費；營業稅 5% 外加，由公司負擔，不從保費扣）
 * - 佣金率表 comm_rate 有版本（comm_rate_ver）：依出單日取「已生效、生效日 ≦ 出單日」最新的版本
 *   同一版本內：保經先找該保經代號的設定，沒有再用「全部保經」；計算方式 R 比率（rate）／F 定額（fixed_amt，每張保單）
 * - 主檔 ao_commit：每筆帳款一筆（保單合計、收支狀態、彙計／支付單號）
 *   明細 ao_commit_dtl：依險類 insure_kind 拆開（代碼＝佣金支出會計科目，見 gl_premium_map.commit_code）
 *   目前一張保單只有一個險類，所以明細一筆；之後一張保單有多個險類（例：住火＋地震）時，主檔一筆、明細多筆
 * - 收支註記 fstatus：N 未收費 → R 已收費（實收實付，可付）→ S 已彙計（對帳單）→ P 已支付
 */

const COMMIT_SCHEMA = `
-- ═════════ 佣金 ═════════
INSERT INTO gl_accounts (code, name, category, dc) VALUES
  ('2151', '應付佣金',                     '負債', 'C'),
  ('5121', '佣金支出－火災保險',           '費用', 'D'),
  ('5122', '佣金支出－強制汽車責任保險',   '費用', 'D'),
  ('5123', '佣金支出－任意汽車保險',       '費用', 'D'),
  ('5124', '佣金支出－旅行平安保險',       '費用', 'D')
ON CONFLICT (code) DO NOTHING;
INSERT INTO gl_account_map (map_key, account_code, note) VALUES ('COMM_AP', '2151', '應付佣金')
ON CONFLICT (map_key) DO NOTHING;

-- 險種字軌 → 佣金支出科目（＝佣金明細檔險類 insure_kind）
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS commit_code VARCHAR(10);
UPDATE gl_premium_map SET commit_code = CASE prefix WHEN 'PF' THEN '5121' WHEN 'CC' THEN '5122' WHEN 'AC' THEN '5123' WHEN 'TA' THEN '5124' END
 WHERE commit_code IS NULL AND prefix IN ('PF', 'CC', 'AC', 'TA');

-- 佣金率版本：草稿 → 生效（之後不可修改，要調整請複製成新版本）；生效日未到的版本可停用
CREATE TABLE IF NOT EXISTS comm_rate_ver (
  ver_id       SERIAL      PRIMARY KEY,
  ver_no       VARCHAR(10) NOT NULL UNIQUE,          -- 版本號 V001、V002 …
  eff_date     DATE        NOT NULL,                 -- 生效日（依出單日套用）
  status       VARCHAR(4)  NOT NULL DEFAULT '草稿',  -- 草稿 / 生效 / 停用
  note         VARCHAR(100) NOT NULL DEFAULT '',
  created_by   VARCHAR(10) NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_by VARCHAR(10) NOT NULL DEFAULT '',
  activated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS comm_rate (
  ver_id     INTEGER     NOT NULL REFERENCES comm_rate_ver(ver_id) ON DELETE CASCADE,
  agent_type CHAR(1)     NOT NULL CHECK (agent_type IN ('E', 'B')),  -- E 公司業代 / B 保經公司
  ibroker    VARCHAR(10) NOT NULL DEFAULT '',        -- 保經代號；'' = 全部保經（公司業代固定 ''）
  prefix     VARCHAR(4)  NOT NULL,                   -- 險種（保單號碼字軌）
  calc       CHAR(1)     NOT NULL CHECK (calc IN ('R', 'F')),        -- R 比率 / F 定額
  rate       NUMERIC(7,4)  NOT NULL DEFAULT 0,       -- 0.1500 = 15%
  fixed_amt  NUMERIC(14,0) NOT NULL DEFAULT 0,       -- 每張保單定額
  PRIMARY KEY (ver_id, agent_type, ibroker, prefix)
);
INSERT INTO comm_rate_ver (ver_no, eff_date, status, note, created_by, activated_by, activated_at)
SELECT 'V001', DATE '2000-01-01', '生效', '初始版本：公司業代 15%、保經 25%、強制險定額 250', 'system', 'system', now()
 WHERE NOT EXISTS (SELECT 1 FROM comm_rate_ver);
INSERT INTO comm_rate (ver_id, agent_type, ibroker, prefix, calc, rate, fixed_amt)
SELECT v.ver_id, x.agent_type, '', x.prefix, x.calc, x.rate, x.fixed_amt
  FROM comm_rate_ver v,
       (VALUES ('E', 'PF', 'R', 0.15, 0), ('E', 'AC', 'R', 0.15, 0), ('E', 'TA', 'R', 0.15, 0), ('E', 'CC', 'F', 0, 250),
               ('B', 'PF', 'R', 0.25, 0), ('B', 'AC', 'R', 0.25, 0), ('B', 'TA', 'R', 0.25, 0), ('B', 'CC', 'F', 0, 250))
         AS x(agent_type, prefix, calc, rate, fixed_amt)
 WHERE v.ver_no = 'V001' AND NOT EXISTS (SELECT 1 FROM comm_rate r WHERE r.ver_id = v.ver_id);

-- 佣金檔（規格 ao_officer_commit，35 欄；序號 1～33 依規格，後面為本系統追加）
CREATE TABLE IF NOT EXISTS ao_commit (
  ipolicy1    CHAR(20)      NOT NULL DEFAULT '',     --  1 保單號碼 1
  ipolicy2    CHAR(20)      NOT NULL DEFAULT '',     --  2 保單號碼 2
  iendorse    CHAR(20)      NOT NULL DEFAULT '',     --  3 批單號碼
  iofficer    CHAR(10)      NOT NULL DEFAULT '',     --  4 經辦人
  ibroker     CHAR(10)      NOT NULL DEFAULT '',     --  5 經紀人
  icard       CHAR(20)      NOT NULL DEFAULT '',     --  6 保卡號碼
  insure_type CHAR(2)       NOT NULL DEFAULT '',     --  7 險別 C 車險 F 火險 M 水險 O 其他險（同帳款檔）
  ircv        CHAR(12)      NOT NULL DEFAULT '',     --  8 收費單號
  drcv        DATE,                                  --  9 收費日
  icur        CHAR(2)       NOT NULL DEFAULT 'NT',   -- 10 幣別
  mcover      DECIMAL(17,4) NOT NULL DEFAULT 0,      -- 11 保額
  mpremium    DECIMAL(17,4) NOT NULL DEFAULT 0,      -- 12 保費（計佣保費＝出單保費）
  mcommit     DECIMAL(17,4) NOT NULL DEFAULT 0,      -- 13 佣金
  magent      DECIMAL(17,4) NOT NULL DEFAULT 0,      -- 14 代理費
  mdeal       DECIMAL(17,4) NOT NULL DEFAULT 0,      -- 15 手續費
  ptax        DECIMAL(11,4) NOT NULL DEFAULT 0,      -- 16 代扣稅款（率）
  fbig_rcv    CHAR(1)       NOT NULL DEFAULT 'N',    -- 17 大宗件否 N 一般 Y 大宗
  igroup      CHAR(12)      NOT NULL DEFAULT '',     -- 18 彙計單號（對帳單）
  dgroup      DATE,                                  -- 19 彙計日
  ipay        CHAR(12)      NOT NULL DEFAULT '',     -- 20 支付單號
  dpay        DATE,                                  -- 21 支付日
  dplyend     DATE,                                  -- 22 出單日
  ftype       CHAR(1)       NOT NULL DEFAULT 'P',    -- 23 保單型態 P 保單 E 批單
  iacc        CHAR(12)      NOT NULL DEFAULT '',     -- 24 立帳傳票
  dacc        DATE,                                  -- 25 立帳日期
  mcommit_nt  INTEGER       NOT NULL DEFAULT 0,      -- 26 台幣佣金
  magent_nt   INTEGER       NOT NULL DEFAULT 0,      -- 27 台幣代理費
  mdeal_nt    INTEGER       NOT NULL DEFAULT 0,      -- 28 台幣手續費
  fstatus     CHAR(1)       NOT NULL DEFAULT 'N',    -- 29 收支註記 N 未收費 R 已收費 S 已彙計 P 已支付
  voucher     CHAR(12)      NOT NULL DEFAULT '',     -- 30 彙計製票號碼
  sys_source  CHAR(10)      NOT NULL DEFAULT '',     -- 31 系統來源別
  ibig_sales  CHAR(10)      NOT NULL DEFAULT '',     -- 32 車商營業員代號
  irelative   CHAR(20)      NOT NULL DEFAULT '',     -- 33 車險關連保單號
  id          BIGSERIAL     PRIMARY KEY,             -- 以下為本系統追加
  ledger_id   BIGINT        NOT NULL UNIQUE,         -- 帳款檔 ao_plyedr_prem.id
  agent_type  CHAR(1)       NOT NULL,                -- E 公司業代 / B 保經
  ver_no      VARCHAR(10)   NOT NULL DEFAULT '',     -- 套用的佣金率版本
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ao_commit_x1 ON ao_commit (ipolicy1, ipolicy2, iendorse);
CREATE INDEX IF NOT EXISTS ao_commit_x2 ON ao_commit (fstatus, agent_type, ibroker, iofficer);
CREATE INDEX IF NOT EXISTS ao_commit_x3 ON ao_commit (dplyend);

-- 佣金明細檔（規格 ao_commit_detail，15 欄；依險類拆）
CREATE TABLE IF NOT EXISTS ao_commit_dtl (
  ipolicy1    CHAR(20)      NOT NULL DEFAULT '',     --  1 保單號碼 1
  ipolicy2    CHAR(20)      NOT NULL DEFAULT '',     --  2 保單號碼 2
  iendorse    CHAR(20)      NOT NULL DEFAULT '',     --  3 批單號碼
  insure_kind CHAR(10)      NOT NULL DEFAULT '',     --  4 險類（代碼同會計科子目：佣金支出科目）
  icur        CHAR(2)       NOT NULL DEFAULT 'NT',   --  5 幣別
  mcommit     DECIMAL(17,4) NOT NULL DEFAULT 0,      --  6 佣金
  magent      DECIMAL(17,4) NOT NULL DEFAULT 0,      --  7 代理費
  mdeal       DECIMAL(17,4) NOT NULL DEFAULT 0,      --  8 手續費
  ptax        DECIMAL(11,4) NOT NULL DEFAULT 0,      --  9 代扣稅率
  mcommit_nt  INTEGER       NOT NULL DEFAULT 0,      -- 10 台幣佣金
  magent_nt   INTEGER       NOT NULL DEFAULT 0,      -- 11 台幣代理費
  mdeal_nt    INTEGER       NOT NULL DEFAULT 0,      -- 12 台幣手續費
  pagent      DECIMAL(11,4) NOT NULL DEFAULT 0,      -- 13 代理費率
  iofficer    CHAR(10)      NOT NULL DEFAULT '',     -- 14 經辦人
  ibroker     CHAR(10)      NOT NULL DEFAULT '',     -- 15 經紀人
  id          BIGSERIAL     PRIMARY KEY,             -- 以下為本系統追加
  commit_id   BIGINT        NOT NULL REFERENCES ao_commit(id) ON DELETE CASCADE,
  mpremium    DECIMAL(17,4) NOT NULL DEFAULT 0,      -- 計佣保費（＝出單保費）
  calc        CHAR(1)       NOT NULL DEFAULT 'R',    -- R 比率 / F 定額
  pcommit     DECIMAL(11,4) NOT NULL DEFAULT 0       -- 佣金率（定額時為 0）
);
-- 保經代號檔：保險經紀人 B###、保險代理人 A###
CREATE TABLE IF NOT EXISTS comm_broker (
  ibroker      VARCHAR(10) PRIMARY KEY,              -- 保經代號 B001 / A001
  name         VARCHAR(60) NOT NULL,                 -- 保經公司名稱
  tax_id       VARCHAR(8)  NOT NULL DEFAULT '',      -- 統一編號
  owner        VARCHAR(30) NOT NULL DEFAULT '',      -- 負責人
  phone        VARCHAR(20) NOT NULL DEFAULT '',      -- 公司電話
  bank_code    VARCHAR(7)  NOT NULL DEFAULT '',      -- 匯款銀行代碼（含分行）
  account_no   VARCHAR(20) NOT NULL DEFAULT '',      -- 匯款帳號
  account_name VARCHAR(60) NOT NULL DEFAULT '',      -- 戶名
  active       BOOLEAN     NOT NULL DEFAULT true,
  updated_by   VARCHAR(10) NOT NULL DEFAULT '',
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 保經業代檔：業代代號（＝保經業代登入代號）→ 保經代號
CREATE TABLE IF NOT EXISTS comm_broker_agent (
  agent_code   VARCHAR(10) PRIMARY KEY,              -- 業代代號
  ibroker      VARCHAR(10) NOT NULL REFERENCES comm_broker(ibroker),
  name         VARCHAR(30) NOT NULL DEFAULT '',      -- 姓名
  mobile       VARCHAR(10) NOT NULL DEFAULT '',      -- 手機號碼
  email        VARCHAR(80) NOT NULL DEFAULT '',
  active       BOOLEAN     NOT NULL DEFAULT true,
  updated_by   VARCHAR(10) NOT NULL DEFAULT '',
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comm_broker_agent_x1 ON comm_broker_agent (ibroker);

CREATE UNIQUE INDEX IF NOT EXISTS ao_cdetail_ix_1 ON ao_commit_dtl (ipolicy1, ipolicy2, iendorse, insure_kind, iofficer, ibroker);
`;

const ONLINE_OFFICER = 'ec9999';

/** 身分別：null＝無佣金（網投） */
function agentTypeOf(iofficer, ibroker) {
  const o = String(iofficer || '').trim();
  if (!o || o.toLowerCase() === ONLINE_OFFICER) return null;
  return String(ibroker || '').trim() ? 'B' : 'E';
}

/**
 * 佣金計算（純函式，方便測試）
 * premiumNt：台幣出單保費（計佣基礎）；rate：{ calc, rate, fixed_amt }
 * 回傳 { base（計佣保費）, commit（4 位小數）, commitNt（整數） }
 */
function calcCommission(premiumNt, rate) {
  const prem = Number(premiumNt) || 0;
  const base = Math.round(prem * 10000) / 10000;
  let commit;
  if (rate.calc === 'F') commit = Math.sign(prem) * Number(rate.fixed_amt || 0);
  else commit = Math.round(base * Number(rate.rate || 0) * 10000) / 10000;
  return { base, commit, commitNt: Math.round(commit) };
}

/** 取適用的佣金率（需在交易內；client 為 pg client） */
async function findRate(client, agentType, ibroker, prefix, day) {
  const { rows: [v] } = await client.query(
    `SELECT ver_id, ver_no FROM comm_rate_ver WHERE status = '生效' AND eff_date <= $1 ORDER BY eff_date DESC, ver_id DESC LIMIT 1`, [day]);
  if (!v) return null;
  const { rows } = await client.query(
    `SELECT calc, rate, fixed_amt, ibroker FROM comm_rate
      WHERE ver_id = $1 AND agent_type = $2 AND prefix = $3 AND ibroker IN ('', $4)
      ORDER BY (ibroker = '') LIMIT 1`, [v.ver_id, agentType, prefix, agentType === 'B' ? String(ibroker || '').trim() : '']);
  return rows[0] ? { ...rows[0], ver_no: v.ver_no } : { none: true, ver_no: v.ver_no };
}

let tableReady = false;
/** 佣金資料表是否已建立（部署後還沒執行 /api/init 時，出單不受影響、之後補建） */
async function ready(client) {
  if (tableReady) return true;
  const { rows: [r] } = await client.query(`SELECT to_regclass('public.ao_commit') IS NOT NULL AND to_regclass('public.comm_rate') IS NOT NULL
                                                 AND to_regclass('public.comm_broker_agent') IS NOT NULL AS ok`);
  tableReady = Boolean(r.ok);
  return tableReady;
}

/**
 * 依帳款檔一筆寫入佣金帳款檔（主檔＋明細）；已建過不重建
 * 回傳 { created, reason?, commitNt? }
 */
async function writeCommission(client, ledgerId) {
  if (!(await ready(client))) return { created: false, reason: '佣金資料表未建立' };
  const { rows: [l] } = await client.query(
    `SELECT p.*, m.tax_rate, m.commit_code FROM ao_plyedr_prem p
       LEFT JOIN gl_premium_map m ON m.prefix = left(rtrim(p.ipolicy1), 2)
      WHERE p.id = $1`, [ledgerId]);
  if (!l) return { created: false, reason: '查無帳款' };
  const agentType = agentTypeOf(l.iofficer, l.ibroker);
  if (!agentType) return { created: false, reason: '網投（B2C）無佣金' };
  let ibroker = String(l.ibroker || '').trim();
  if (agentType === 'B') {
    const { rows: [a] } = await client.query('SELECT ibroker FROM comm_broker_agent WHERE agent_code = $1 AND active', [String(l.iofficer).trim()]);
    if (a) ibroker = a.ibroker.trim();
  }
  const { rows: [ex] } = await client.query('SELECT id FROM ao_commit WHERE ledger_id = $1', [ledgerId]);
  if (ex) return { created: false, reason: '已建立' };
  const t = (v) => String(v ?? '').trim();
  if (t(l.ftype) !== 'P') return writeEndorseCommission(client, l);
  const prefix = String(l.ipolicy1).trim().slice(0, 2);
  if (!l.commit_code) return { created: false, reason: `險種 ${prefix} 未設定佣金支出科目` };
  const day = l.dplyend;
  const rate = await findRate(client, agentType, ibroker, prefix, day);
  if (!rate) return { created: false, reason: '沒有已生效的佣金率版本' };
  if (rate.none) return { created: false, reason: `佣金率版本 ${rate.ver_no} 沒有 ${agentType === 'B' ? '保經' : '公司業代'}／${prefix} 的設定` };
  const c = calcCommission(l.mprem_nt, rate);
  const paid = String(l.frcvpay).trim() === 'P';
  const { rows: [m] } = await client.query(
    `INSERT INTO ao_commit (ipolicy1, ipolicy2, iendorse, iofficer, ibroker, icard, insure_type, ircv, drcv, icur,
       mpremium, mcommit, mcommit_nt, dplyend, ftype, fstatus, sys_source, irelative, ledger_id, agent_type, ver_no)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) RETURNING id`,
    [t(l.ipolicy1), t(l.ipolicy2), t(l.iendorse), t(l.iofficer), ibroker, t(l.icard), t(l.insure_type),
      paid ? t(l.ipay) : '', paid ? l.dpay : null, t(l.icur) || 'NT',
      c.base, c.commit, c.commitNt, day, t(l.ftype) === 'E' ? 'E' : 'P', paid ? 'R' : 'N',
      t(l.sys_source), t(l.irelative), ledgerId, agentType, rate.ver_no]);
  await client.query(
    `INSERT INTO ao_commit_dtl (ipolicy1, ipolicy2, iendorse, insure_kind, icur, mcommit, mcommit_nt, iofficer, ibroker,
       commit_id, mpremium, calc, pcommit)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [t(l.ipolicy1), t(l.ipolicy2), t(l.iendorse), l.commit_code, t(l.icur) || 'NT', c.commit, c.commitNt,
      t(l.iofficer), ibroker, m.id, c.base, rate.calc, rate.calc === 'R' ? Number(rate.rate) : 0]);
  return { created: true, commitNt: c.commitNt, verNo: rate.ver_no };
}

/**
 * 批單（批加／批減／退保／註銷）的佣金：沿用原保單的佣金設定（身分別、經辦人、經紀人、版本、佣金率），不重新查佣金率
 * 比率：批單保費 × 原佣金率；定額：原佣金 × 批單保費 ÷ 原保費（註銷全額追回、退保依退費比例追回）
 * 原保單沒有佣金（網投）→ 批單也沒有
 */
async function writeEndorseCommission(client, l) {
  const t = (v) => String(v ?? '').trim();
  const { rows: [o] } = await client.query(
    `SELECT c.*, d.insure_kind, d.calc, d.pcommit FROM ao_commit c JOIN ao_commit_dtl d ON d.commit_id = c.id
      WHERE rtrim(c.ipolicy1) = $1 AND c.ftype = 'P' ORDER BY c.id LIMIT 1`, [t(l.ipolicy1)]);
  if (!o) return { created: false, reason: '原保單沒有佣金' };
  const prem = Number(l.mprem_nt) || 0;
  let commit;
  if (o.calc === 'F') {
    const op = Number(o.mpremium) || 0;
    commit = op ? Math.round(((Number(o.mcommit) * prem) / op) * 10000) / 10000 : 0;
  } else {
    commit = Math.round(prem * Number(o.pcommit) * 10000) / 10000;
  }
  const commitNt = Math.round(commit);
  const paid = t(l.frcvpay) === 'P';
  const { rows: [m] } = await client.query(
    `INSERT INTO ao_commit (ipolicy1, ipolicy2, iendorse, iofficer, ibroker, icard, insure_type, ircv, drcv, icur,
       mpremium, mcommit, mcommit_nt, dplyend, ftype, fstatus, sys_source, irelative, ledger_id, agent_type, ver_no)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'E', $15, $16, $17, $18, $19, $20) RETURNING id`,
    [t(l.ipolicy1), t(l.ipolicy2), t(l.iendorse), t(o.iofficer), t(o.ibroker), t(l.icard), t(l.insure_type),
      paid ? t(l.ipay) : '', paid ? l.dpay : null, t(l.icur) || 'NT', prem, commit, commitNt, l.dplyend, paid ? 'R' : 'N',
      t(l.sys_source), t(l.irelative), l.id, o.agent_type, t(o.ver_no)]);
  await client.query(
    `INSERT INTO ao_commit_dtl (ipolicy1, ipolicy2, iendorse, insure_kind, icur, mcommit, mcommit_nt, iofficer, ibroker,
       commit_id, mpremium, calc, pcommit)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [t(l.ipolicy1), t(l.ipolicy2), t(l.iendorse), t(o.insure_kind), t(l.icur) || 'NT', commit, commitNt,
      t(o.iofficer), t(o.ibroker), m.id, prem, o.calc, Number(o.pcommit)]);
  return { created: true, commitNt, verNo: t(o.ver_no) };
}

/** 收費沖銷後：佣金改「已收費」（實收實付） */
async function markReceived(client, ledgerIds, rcvNo, day) {
  if (!(await ready(client))) return;
  await client.query(
    `UPDATE ao_commit SET fstatus = 'R', ircv = $2, drcv = $3 WHERE ledger_id = ANY($1::bigint[]) AND fstatus = 'N'`,
    [ledgerIds, rcvNo, day]);
}

/**
 * 補建：已出單、還沒有佣金帳款的帳款全部補上（可重複執行）
 * 另：尚未立帳、尚未彙計的佣金帳款，計佣保費與出單保費不同（舊版用未稅保費）→ 刪除重算
 */
async function backfill(client) {
  if (!(await ready(client))) return { checked: 0, created: 0, recalculated: 0, skipped: [] };
  const { rows: del } = await client.query(
    `DELETE FROM ao_commit c USING ao_plyedr_prem p
      WHERE p.id = c.ledger_id AND c.iacc = '' AND c.igroup = '' AND c.fstatus IN ('N', 'R') AND c.mpremium <> p.mprem_nt RETURNING c.id`);
  const recalculated = del.length;
  const { rows } = await client.query(
    `SELECT p.id FROM ao_plyedr_prem p
      WHERE NOT EXISTS (SELECT 1 FROM ao_commit c WHERE c.ledger_id = p.id)
        AND lower(rtrim(p.iofficer)) NOT IN ('', $1)
      ORDER BY p.id`, [ONLINE_OFFICER]);
  let created = 0;
  const skipped = [];
  for (const r of rows) {
    const x = await writeCommission(client, r.id);
    if (x.created) created += 1;
    else skipped.push({ ledgerId: r.id, reason: x.reason });
  }
  return { checked: rows.length, created, recalculated: recalculated || 0, skipped };
}

module.exports = { COMMIT_SCHEMA, ONLINE_OFFICER, agentTypeOf, calcCommission, findRate, writeCommission, markReceived, backfill };
