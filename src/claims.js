/**
 * 理賠帳款檔：理賠帳款檔 ao_stl_close（22 欄）＋ 理賠帳款明細檔 ao_stl_close_dtl（11 欄）
 * 依客戶規格（泰安產物 保費帳務 v2.00），另加擴充欄位 iacc／dacc（結案立帳傳票號碼／日期）
 *
 * 汽車險理賠結案 → 由理賠系統（Supabase Edge Function close-claim）呼叫 /api/external（type: claim-close）
 *   賠款號碼 iclose：SC + 民國年月日 + 4 碼（policy_no_seq 字首 SC）
 *   明細依險類拆列：強制險 5111、任意險 5112（代碼同會計科子目）
 * 傳票開立：借 保險賠款（依險類）／貸 應付保險賠款（逐案）
 */

const CLAIM_FIELDS = [
  // [序號, 欄位, 中文名稱, 型態, 代碼說明]
  [1, 'iclose', '賠款號碼', 'CHAR(20)'],
  [2, 'iclose_type', '賠案次數', 'CHAR(5)'],
  [3, 'fstl', '賠案性質', 'CHAR(1)', { 1: '賠款', 2: '追償' }],
  [4, 'dclose', '賠案日', 'DATE'],
  [5, 'icls_dept', '賠案分公司', 'CHAR(2)'],
  [6, 'ipolicy1', '保單號碼1', 'CHAR(20)'],
  [7, 'ipolicy2', '保單號碼2', 'CHAR(20)'],
  [8, 'iclaim', '受理號碼', 'CHAR(20)'],
  [9, 'freceive', '追償性質', 'CHAR(1)', { 1: '郵撥件', 2: '其他' }],
  [10, 'ireceive', '追償暫收編號', 'CHAR(12)'],
  [11, 'fstl_sta', '賠案狀態', 'CHAR(1)', { N: '未審', F: '審過', S: '彙計', P: '支付', C: '理賠退件' }],
  [12, 'cprocess', '說明', 'CHAR(60)'],
  [13, 'icur', '幣別', 'CHAR(2)'],
  [14, 'mstl_sum', '賠款金額', 'NUMERIC(17,4)'],
  [15, 'mproc_sum', '賠款費用', 'NUMERIC(17,4)'],
  [16, 'msalv_sum', '殘值', 'NUMERIC(17,4)'],
  [17, 'insure_type', '險別', 'CHAR(1)', { C: '車險', M: '水險', F: '火險', O: '其他險' }],
  [18, 'mstl_sum_nt', '台幣賠款金額', 'INTEGER'],
  [19, 'mproc_sum_nt', '台幣理賠費用', 'INTEGER'],
  [20, 'msalv_sum_nt', '台幣殘值', 'INTEGER'],
  [21, 'igroup', '彙計單號', 'CHAR(12)'],
  [22, 'sys_source', '系統別', 'CHAR(3)', { CAR: '車險', MAR: '水險', FIR: '火險', OTH: '其他險' }],
  // 系統擴充欄位（規格外）
  [23, 'iacc', '立帳製票號碼', 'CHAR(12)'],
  [24, 'dacc', '立帳製票日期', 'DATE'],
];

const CLAIM_DTL_FIELDS = [
  [1, 'iclose', '賠款號碼', 'CHAR(20)'],
  [2, 'iclose_type', '賠案次數', 'CHAR(5)'],
  [3, 'fstl', '賠案性質', 'CHAR(1)'],
  [4, 'insure_kind', '險類（代碼同會計科子目）', 'CHAR(10)'],
  [5, 'icur', '幣別', 'CHAR(2)'],
  [6, 'mstl', '保險賠款', 'NUMERIC(17,4)'],
  [7, 'mproc', '理賠費用', 'NUMERIC(17,4)'],
  [8, 'msalv', '殘值', 'NUMERIC(17,4)'],
  [9, 'mstl_nt', '台幣保險賠款', 'NUMERIC(17,4)'],
  [10, 'mproc_nt', '台幣理賠費用', 'NUMERIC(17,4)'],
  [11, 'msalv_nt', '台幣殘值', 'NUMERIC(17,4)'],
];

const colSql = ([, name, , type]) => {
  if (/^CHAR/.test(type)) return `${name} ${type} NOT NULL DEFAULT ''`;
  if (/^(NUMERIC|INTEGER)/.test(type)) return `${name} ${type} NOT NULL DEFAULT 0`;
  return `${name} ${type}`; // DATE 可為空
};

const CLAIM_SCHEMA = `
-- ═════════ 理賠帳款檔 ═════════
CREATE TABLE IF NOT EXISTS ao_stl_close (
  id BIGSERIAL PRIMARY KEY,
  ${CLAIM_FIELDS.map(colSql).join(',\n  ')},
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ao_stlclose_ix_1 ON ao_stl_close (iclose, iclose_type, fstl);
CREATE UNIQUE INDEX IF NOT EXISTS ao_stlclose_ix_claim ON ao_stl_close (sys_source, iclaim, iclose_type, fstl);  -- 同一受理案件不重複結案
CREATE INDEX IF NOT EXISTS ao_stlclose_ix_2 ON ao_stl_close (dclose);

CREATE TABLE IF NOT EXISTS ao_stl_close_dtl (
  id BIGSERIAL PRIMARY KEY,
  ${CLAIM_DTL_FIELDS.map(colSql).join(',\n  ')}
);
CREATE UNIQUE INDEX IF NOT EXISTS ao_stlcls_ix_1 ON ao_stl_close_dtl (iclose, iclose_type, fstl, insure_kind);
`;

/** 汽車險結案險類：強制險 CC → 5111、任意險 AC → 5112 */
const CLAIM_KINDS = {
  CC: { insure_kind: '5111', label: '強制汽車責任保險' },
  AC: { insure_kind: '5112', label: '任意汽車保險' },
};

/** 組出理賠帳款檔主檔＋明細（金額為台幣整數） */
function buildClaimClose(c, iclose, day) {
  const details = c.items.filter((it) => it.amount > 0).map((it) => ({
    iclose, iclose_type: '1', fstl: '1',
    insure_kind: CLAIM_KINDS[it.kind].insure_kind,
    icur: 'NT', mstl: it.amount, mproc: 0, msalv: 0, mstl_nt: it.amount, mproc_nt: 0, msalv_nt: 0,
  }));
  const total = details.reduce((t, d) => t + d.mstl, 0);
  const master = {
    iclose,
    iclose_type: '1',          // 第 1 次結案
    fstl: '1',                 // 賠款
    dclose: day,
    ipolicy1: c.policyNo || '',
    ipolicy2: '',
    iclaim: c.claimNo,         // 理賠系統立案編號
    fstl_sta: 'F',             // 審過（結案）；付款後改 P 支付
    cprocess: String(c.description || '').slice(0, 60),
    icur: 'NT',
    mstl_sum: total, mproc_sum: 0, msalv_sum: 0,
    insure_type: 'C',
    mstl_sum_nt: total, mproc_sum_nt: 0, msalv_sum_nt: 0,
    sys_source: 'CAR',
  };
  return { master, details };
}

/**
 * 未決賠款檔（已報未付，逐案估計）：理賠系統「預估確立」寫入；結案 → 已結案（0）；註銷立案 → 已註銷（0）
 * 異動紀錄 ao_claim_reserve_log：財會依月底日期重建各案當時的預估金額（未決賠款準備）
 */
const RESERVE_SCHEMA = `
CREATE TABLE IF NOT EXISTS ao_claim_reserve (
  iclaim       VARCHAR(20)   NOT NULL,                -- 受理號碼（理賠系統立案編號）
  insure_kind  VARCHAR(2)    NOT NULL,                -- CC 強制險 / AC 任意險
  ipolicy1     VARCHAR(20)   NOT NULL DEFAULT '',
  description  VARCHAR(60)   NOT NULL DEFAULT '',
  dreport      DATE,                                  -- 立案日
  mest         NUMERIC(14,0) NOT NULL DEFAULT 0,      -- 目前預估金額
  status       VARCHAR(4)    NOT NULL DEFAULT '未決',  -- 未決 / 已結案 / 已註銷
  dupdate      DATE          NOT NULL,                -- 最後異動日
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  PRIMARY KEY (iclaim, insure_kind)
);
CREATE TABLE IF NOT EXISTS ao_claim_reserve_log (
  id           BIGSERIAL     PRIMARY KEY,
  iclaim       VARCHAR(20)   NOT NULL,
  insure_kind  VARCHAR(2)    NOT NULL,
  dchange      DATE          NOT NULL,                -- 異動日
  mest_before  NUMERIC(14,0) NOT NULL DEFAULT 0,
  mest         NUMERIC(14,0) NOT NULL DEFAULT 0,      -- 異動後預估（結案、註銷為 0）
  status       VARCHAR(4)    NOT NULL,
  source       VARCHAR(10)   NOT NULL DEFAULT '',     -- 預估確立 / 結案 / 註銷
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ao_claim_reserve_log_x1 ON ao_claim_reserve_log (iclaim, insure_kind, dchange, id);
`;

module.exports = { CLAIM_FIELDS, CLAIM_DTL_FIELDS, CLAIM_SCHEMA, RESERVE_SCHEMA, CLAIM_KINDS, buildClaimClose };
