# 住火地震暨居家綜合保險 報價系統

Vercel（靜態頁＋Serverless Functions）＋ Neon PostgreSQL。畫面依「報價／承保內容／試算結果／要保書填寫」版面製作。

```
fire-eq-quote/
├─ public/                前端畫面 index.html / style.css / app.js（Vercel 直接當網站）
├─ api/                   Vercel Functions：health / refdata / suggest / calc / quotes / init
├─ src/premium.js         保費計算引擎（純函式，有單元測試）
├─ src/handlers.js        API 邏輯（Vercel 與本機共用）
├─ src/db.js              資料存取（Neon；未設定時用記憶體模式）
├─ src/refdata.js         初始費率／造價表／郵遞區號（種子資料）
├─ src/schema.js          資料表定義
├─ src/seed.js            產生種子資料 SQL
├─ db/schema.sql, seed.sql 同上內容的 SQL 檔（可貼 Neon SQL Editor）
├─ server.js              本機開發用（npm run dev），Vercel 不使用
├─ vercel.json            函式區域 sin1（新加坡，與 Neon 同區）
└─ test/premium.test.js
```

---

## 一、部署步驟（Vercel）

### 1. 上傳到 GitHub
把本資料夾**所有內容**（含 `.gitignore`）放到 repo `fire-eq-quote` 的最上層。
若 repo 裡還有舊版的 `.codesandbox` 資料夾，可以刪掉（留著也不影響）。

### 2. Vercel 匯入專案
1. Vercel → **Add New… → Project** → 選 `fire-eq-quote` → **Import**
2. 設定：
   - **Framework Preset**：`Other`
   - **Root Directory**：`./`
   - **Build Command / Output Directory / Install Command**：都不用改（留空/預設）
3. 按 **Deploy**。此時網站可開，右上角會顯示橘色「記憶體模式」（還沒接資料庫）。

### 3. 連接 Neon 資料庫（自動帶入 DATABASE_URL）
1. Vercel → **Storage** → 點 `fire-eq-quote` 資料庫 → 右上 **Connect to Project**
2. 選剛建立的 Vercel 專案；Environments 全勾（Development / Preview / Production）；**Custom Prefix 留空**（變數名才會是 `DATABASE_URL`）→ **Connect**
3. 回到專案 → **Deployments** → 最新一筆右側 **⋯ → Redeploy**（環境變數要重新部署才生效）

### 4. 初始化／更新資料庫（第一次部署，以及每次資料表有變動的新版部署後）
瀏覽器開：
```
https://你的專案網址.vercel.app/api/init
```
看到 `✔ 資料表建立／更新完成`、`plans: 4`、`coverages: 8` 即成功。
可重複執行，不會刪除報價單；已在 DB 改過的費率不會被覆蓋。

### 5. 使用
開 `https://你的專案網址.vercel.app/`，右上角顯示綠色 **Neon DB** 即完成。

### 本機開發（選用）
```bash
npm install
cp .env.example .env    # 填入 Neon 連線字串；不填則為記憶體模式
npm run dev             # http://localhost:3000
npm test
```

---
## 二、保費計算公式

### 1. 建議保額（重置成本）—「建議保額」按鈕
```
建築物本體造價 = 每坪單價 × 權狀面積（坪，含公設）
  每坪單價 = 造價參考表[地區別][總樓層數] × 構造乘數
           ‧ 鋼筋混凝土、加強磚造：×1.00
           ‧ 鋼骨造、鋼骨鋼筋混凝土：×1.16（另加 16%）
           ‧ 磚、木、石及金屬構造：固定 34,000 元/坪
裝潢總價     = 每坪裝潢單價（1 萬～10 萬元）× 面積
重置成本     = 本體造價 + 裝潢總價 → 無條件進位到「萬元」＝建議不動產保額
```

**臺灣地區住宅類建築造價參考表**（產險公會，114 年 1 月 1 日實施，單位：元/坪）

| 總樓層數 | 第1區 臺北市 | 第2區 桃園、新北、基隆（外島比照） | 第3區 竹苗、中、雲彰投、嘉 | 第4區 宜、南、高、屏 | 第5區 花、東 |
|---|---:|---:|---:|---:|---:|
| 1 | 69,900 | 65,900 | 59,200 | 57,800 | 61,800 |
| 2 | 74,000 | 69,900 | 63,200 | 61,800 | 65,900 |
| 3 | 79,300 | 75,200 | 68,500 | 67,300 | 71,300 |
| 4~5 | 83,300 | 80,700 | 71,300 | 67,300 | 71,300 |
| 6~8 | 99,500 | 92,800 | 82,000 | 80,700 | 83,300 |
| 9~10 | 104,900 | 96,800 | 86,100 | 83,300 | 87,400 |
| 11~12 | 113,000 | 104,900 | 92,800 | 91,400 | 95,400 |
| 13~14 | 115,600 | 107,600 | 96,800 | 95,400 | 98,200 |
| 15~16 | 129,000 | 121,100 | 108,900 | 107,600 | 111,600 |
| 17~18 | 145,200 | 137,100 | 123,700 | 122,300 | 126,400 |
| 19~20 | 160,100 | 150,600 | 138,500 | 137,100 | 139,900 |
| 21 以上 | 177,500 | 160,100 | 148,000 | 145,200 | 149,200 |

### 2. 住宅火災保險
```
自動附加動產 = min(不動產保額 × 30%, 80 萬)        ← 免費附加，不計保費
火險全年保費 = (不動產保額 + 加保動產) × 費率‰ × 公司費率係數 ÷ 1000
火險保費     = 火險全年保費 × 短期費率%（一年 = 100%），四捨五入到元
```
建築等級費率（每千元，公會規章 A0001 住宅，存在 `building_grades` 表）：

| 等級 | 特一 | 特二 | 頭等 | 二等 | 三等 |
|---|---|---|---|---|---|
| 費率‰ | 0.43 | 0.51 | 0.61 | 0.94 | 1.25 |

> ⚠ **住宅火險是自由費率**（98 年 4 月起已無統一規章費率），上表是公會最後公開的規章基本費率，只當起始值。
> 請把 `building_grades.fire_rate` 改成貴公司向金管會報備的費率，或調整 `settings.fire_rate_factor`（例如 0.6 = 打 6 折）。
> 改完約 1 分鐘內生效（參考資料快取 60 秒）。

建築等級：系統依「外牆構造」建議等級，屋頂為瓦／金屬往下調一級、木竹往下調兩級，承辦人可直接改下拉選單。

### 3. 住宅地震基本保險
```
地震保額 = min(建築物本體造價（不含裝潢）, 150 萬)，四捨五入到萬元
           （未填面積時以不動產保額代替）
地震保費 = 1,350 × 地震保額 ÷ 150 萬 × 地震短期費率%
```
全國單一費率，不因地區、構造、屋齡而不同；保額 150 萬時全年 1,350 元，未滿 150 萬按比例。另含臨時住宿費用 20 萬元（給付項目，不另計保費）。

### 4. 短期費率表（未滿一年；不滿一個月以一個月計）

| 月數 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 火災保險 % | 15 | 25 | 35 | 45 | 55 | 65 | 75 | 80 | 85 | 90 | 95 | 100 |
| 地震基本 % | 19 | 26 | 34 | 42 | 49 | 56 | 64 | 71 | 78 | 86 | 93 | 100 |

### 5. 試算範例
臺北市中正區、12 層 RC、30 坪、裝潢 1 萬/坪、特一、一年：
- 本體 113,000 × 30 = 3,390,000；裝潢 300,000 → 不動產保額 369 萬
- 火險 3,690,000 × 0.43 ÷ 1000 = **1,587 元**
- 地震 min(339 萬, 150 萬) = 150 萬 → **1,350 元**
- 總保費 **2,937 元**；自動附加動產 80 萬

### 6. 居家綜合保險（HA / HB / HC）
```
財物損害保費 = 方案固定費 + 財損保額 × 方案費率‰              （不分建築等級）
第三人責任   = 依選項查表（200/400 萬 → 0 元，含於財物損害保險內）
附加險       = 依「方案 × 險種 × 選項」查表；綠能升級 = 財損保額 × 方案費率‰（保額跟財損保額，不可改）
基本地震     = 同住火規則；勾選「已投保住宅地震險」則不計
各項 × 短期費率%（居家用火險短期表、地震用地震短期表）
```

| 方案 | 財物損害 | 依據 |
|---|---|---|
| HA 居家綜合險A式（基本保障） | 0.239‰ | 500 萬 = 1,195 元 |
| HB 居家綜合險B式（基本保障、竊盜） | 1,329 元 + 0.109‰ | 300 萬 = 1,656、500 萬 = 1,874 |
| HC 居家綜合險C式（基本保障、颱風及洪水） | 0.6736‰ | 500 萬 = 3,368 元 |

| 附加險（預設選項） | A式 | B式 | C式 |
|---|---:|---:|---:|
| 傷害保險 100/400 萬（每人/每事故，全家） | 283 | 311 | 311 |
| 輕損地震保險 5 萬 | 34 | 34 | 34 |
| 寵物意外費用補償 1 萬 | 31 | 47 | 76 |
| 承租人火災責任 100 萬 | 315 | 315 | 315 |
| 第三人責任住院及身故慰問金 1/10 萬 | 1 | 1 | 1 |
| 家事代勞費用 0.2 萬 | 41 | 41 | 41 |
| 綠能升級（‰ × 財損保額） | 0.027‰ | 0.016‰ | 0.027‰ |

> 上表數字由參考系統試算畫面反推，測試案例已驗證 A/B/C 三張截圖總保費 2,035 / 2,703 / 4,281 元完全相符。
> 其他選項（例：傷害 200/800、輕損 10 萬）依比例推估，資料表 `coverage_premiums.estimated = true`，待公司費率表確認後直接改 DB。

---

## 三、資料表

| 表 | 用途 |
|---|---|
| `zip_codes` | 3 碼郵遞區號、縣市、鄉鎮區、造價表地區別(1~5) |
| `building_costs` | 造價參考表（含版次 version，新版直接新增一組，系統自動取最新版） |
| `structure_codes` | 建築物構造代碼、造價乘數、固定單價、建議等級 |
| `roof_codes` | 屋頂代碼、等級調整 |
| `building_grades` | 建築等級與火險費率‰ |
| `short_rates` | 短期費率（FIRE / EQ） |
| `settings` | 地震上限/保費、動產附加比例/上限、費率係數、裝潢選項… |
| `banks` | 抵押權人銀行代號 |
| `nationalities` | 國籍代碼 |
| `plans` | 投保方案（HF 住火 / HA~HC 居家）、財損固定費與費率 |
| `coverages` | 險種（第三人責任、各附加險）、計費方式、預設勾選 |
| `coverage_options` | 險種下拉選項（萬元） |
| `coverage_premiums` | 方案 × 險種 × 選項 保費（`estimated` 標示推估值） |
| `coverage_rates` | 依保額計費的險種費率‰（綠能升級） |
| `ao_plyedr_prem` | 保批單帳款檔（規格 1~48 欄，`itakeover_i` 標示不用未建，共 47 欄）。CHAR→VARCHAR 預設空白、DATE 預設 NULL、DECIMAL/INTEGER/SMALLINT 預設 0；索引依規格 ao_plyedr_ix_1(U) ~ ix_4、prem_x1、prem_x2 |
| `policy_no_seq` | 保單號碼每日流水號，依字首分開編（PF 住火、CC 強制車險、AC 任意車險；字首 + 民國年月日 + 4 碼，例 PF11511160001、CC11511180001） |
| `policy_seq` | 舊版住火流水號（已轉入 policy_no_seq 的 PF，保留不刪） |
| `ext_policy_issue` | 外部系統出單對照（來源 + 外部單號 + 保單種類 → 保單號碼），重送時回傳原保單號、不重複出單 |
| `sys_users` | 系統帳號：E 公司業代、B 保經業代（需先建檔，密碼 bcrypt）、C 網投客戶（首次登入自動建檔，只存身分證 HMAC） |
| `gl_accounts` | 會計科目（範例科目表，可直接在 DB 修改名稱、新增科目） |
| `gl_account_map` | 共用科目對照：AR 應收保費、BANK 銀行存款、TAX 應付營業稅 |
| `gl_premium_map` | 保單字軌 → 保費收入科目、營業稅率（PF 5%、CC 0%、AC 5%；新增險種加一筆） |
| `gl_voucher` | 傳票主檔（V + 民國年月日 + 4 碼；借貸不平衡無法寫入） |
| `gl_voucher_line` | 傳票明細（科目、借貸金額、保單號碼子帳、摘要） |
| `bank_accounts` | 銀行帳戶（is_default = 收費存入帳戶；預設 B001，請改為實際銀行與帳號） |
| `prem_suspense` | 暫收保費檔：金流入帳先立暫收（收費單號 R…），沖銷到帳款後改已沖銷 |
| `bank_txn` | 銀行存款檔：沖銷時建立（存入），開收入傳票後壓傳票號碼 |
| `ao_stl_close` | 理賠帳款檔（22 欄＋擴充 iacc／dacc），賠款號碼 SC + 民國年月日 + 4 碼 |
| `ao_stl_close_dtl` | 理賠帳款明細檔，依險類拆列：5111 強制汽車責任保險、5112 任意汽車保險 |
| `gl_voucher_src` | 帳款 → 傳票對照（同一筆帳款同一事件只開一次） |
| `quotes` | 報價單：方案、狀態1（報價中/已要保/已出單）、狀態2（未繳費/已繳費/已銷帳）、住火/地震/居家保費、試算明細；預留 policy_no / issued_at / paid_at；刪除為軟刪除 |
| `quote_seq` | 要保號碼每日流水號（H + 民國年月日 + 4 碼） |


## 四、API

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/health` | 健康檢查，回傳 db = neon / memory |
| GET | `/api/refdata` | 下拉選單與費率表（快取 60 秒，改 DB 費率後最多 1 分鐘生效） |
| POST | `/api/suggest` | 建議保額 |
| POST | `/api/calc` | 保費計算 |
| GET | `/api/quotes?q=報價單號或身分證` | 載入前期資料（最近一筆） |
| GET | `/api/quotes?no=報價單號` | 讀取報價單 |
| GET | `/api/quotes?kw=&status1=&status2=` | 查詢一覽表 |
| POST | `/api/quotes` | `action: save` 儲存報價單／`confirm` 確認要保（伺服器端重算保費；非報價中不可改） |
| DELETE | `/api/quotes?no=報價單號` | 刪除（僅報價中，軟刪除） |
| POST | `/api/issue` | 確認出單 `{quoteNo}`：需「已要保」；單一交易寫入 ao_plyedr_prem、報價單改「已出單」並記錄保單號碼 |
| GET | `/api/ledger?kw=&ftype=&frcvpay=` | 帳款檔清單 |
| GET | `/api/ledger?id=` | 帳款檔內容 |
| POST | `/api/external` | 外部系統出單（汽車險網投），需 header `x-api-key` = 環境變數 `LEDGER_API_KEY`，見下方 |
| GET | `/api/auth?captcha=1` / `?me=1` / `?sso=1` | 驗證碼／目前登入者／跨系統業代憑證 |
| POST | `/api/auth` | `{action:'login', type, code, password, captcha, captchaToken}`、`{action:'logout'}` |
| GET | `/api/vouchers?preview=1&from=&to=` | 傳票預覽（不寫入） |
| POST | `/api/vouchers` | `{action:'create', from, to}` 傳票開立 |
| GET | `/api/vouchers?from=&to=` / `?no=` | 已開傳票清單／傳票內容 |
| GET | `/api/init` | 建立／更新資料表＋種子資料（可重複執行） |

### 出單寫入帳款檔的內容
| 欄位 | 值 |
|---|---|
| ipolicy1 保單號碼1 | PF + 出單日(民國) + 4 碼流水號 |
| dplyend 出單日 | 出單當天（台灣時間） |
| ftype 類別型態 | P（保單） |
| isub 出單公司 | 00 |
| mprem 保費金額 | 報價單保費合計 |
| icur 幣別 | NT |
| aassured 保戶通訊地址 | 報價單通訊地址（郵遞區號＋縣市區＋地址，超過 50 字截斷） |
| dbegin / dend | 報價單保險期間 |
| fcommit 佣金別 | N（一般） |
| frcvpay 收支註記 | N（未收費） |
| nassured 保戶名稱 | 被保險人姓名 |
| insure_type 險別 | PF |
| puredplyend 原始出單日 | 同出單日 |
| mprem_nt 台幣應收保費 | 同 mprem（取整數） |
| 其他欄位 | 空白（日期 NULL、金額 0） |

報價單狀態流程：儲存報價單 → **報價中** → 確認要保 → **已要保** → 確認出單 → **已出單**

### 外部系統出單（汽車險網投）`POST /api/external`

```json
{ "source": "car-online", "extRef": "網投報價單號", "insuredName": "王小明", "mailAddr": "", "paid": true,
  "items": [ { "kind": "CC", "premium": 1250, "start": "1151118", "end": "1161118" },
             { "kind": "AC", "premium": 8800, "start": "1151118", "end": "1161118" } ] }
```
- 強制險 CC、任意險 AC 各出一張保單（號碼各自流水），險別 insure_type 都是 **C**；日期可用民國 7 碼或 YYYY-MM-DD
- 同一 `source + extRef + kind` 重送只回傳原保單號（`existed: true`），不會重複寫入
- 網投已線上繳費（`paid: true`）→ frcvpay = **P**、dpay = 出單日；其餘欄位同住火出單
- 未設定 `LEDGER_API_KEY` 時此 API 回 503（關閉）

### 查詢後的修改／刪除

- 「查詢報價單」→ 查詢 → 畫面下方依狀態出現按鈕：未出單（報價中、已要保）可 **修改**、**刪除**；已要保可 **確認出單**；已出單未繳費可 **確認繳費**
- 已要保的報價單修改後按「儲存報價單」會回到報價中，需再「確認要保」才能出單；已出單不可修改、刪除

### 收費流程

金流入帳 → 立暫收保費檔 → 保費沖銷 → 帳款壓已收費、立銀行存款檔 → 開立收入傳票 → 壓銀存傳票號碼

| 步驟 | 寫入 |
|---|---|
| 金流入帳 | `prem_suspense` 一筆（收費單號 R + 民國年月日 + 4 碼、入帳日、金額、付款方式、來源），狀態未沖銷 |
| 保費沖銷 | 入帳金額＝應收保費合計才沖銷；不符則留在暫收（未沖銷） |
| 帳款壓已收費 | `ao_plyedr_prem`：frcvpay **P**、dpay 收費日、ipay 收費單號、fpay_cond 付款狀況 |
| 立銀行存款檔 | `bank_txn` 存入一筆（預設收費帳戶），傳票號碼空白；暫收改已沖銷 |
| 開立收入傳票 | 「傳票開立」依收費日：借 銀行存款／貸 應收保費 |
| 壓銀存傳票號碼 | `bank_txn.voucher_no`；帳款檔 ircv_acc 收費製票號碼、drcv_acc 收費製票日期（擴充欄位 49、50） |

- 住火：報價單「已出單／未繳費」按 **確認繳費**（模擬金流入帳，選付款方式）→ 自動沖銷，報價單改已繳費
- 汽車險網投：繳費完成出單時同一交易自動入帳、沖銷；強制＋任意共用一張收費單號；付款狀況 信用卡 4、街口支付 5、銀行轉帳 3
- 汽車險 B2B（業代報價投保，car-b2b）：出單時同汽車險網投寫入 CC／AC，`requireAgent: true`，必須帶公司業代／保經業代的選單憑證，帳款檔記錄 iofficer／ibroker
- 旅遊險網投：先繳費、之後出單（投保完成或投保查詢「確定出單」）時寫入帳款檔，保單號碼 **TA** + 民國年月日 + 4 碼、險別 T；收費日用實際繳費日（`paidDate`），付款狀況 信用卡 4
- 外部出單字軌（`src/ledger.js` 的 `EXT_KINDS`）：CC、AC（險別 C）、TA（險別 T）；傳票收入科目在 `gl_premium_map`（TA → 4131 保費收入－旅行平安保險）
- 暫收階段不開傳票（暫收視同銀存、不影響損益），之後會計實作再調整
- 「傳票開立」視窗：**暫收保費明細**（入帳、沖銷狀態、銀存傳票）、**銀行存款明細**（期初、逐筆、累計餘額）
- `POST /api/issue` `{ action:'pay', quoteNo, payCond }`：1 現金／2 開票／3 匯款

### 汽車險理賠結案 → 理賠帳款檔

理賠系統按「結案」→ Supabase Edge Function `close-claim` → `POST /api/external`：

```json
{ "type": "claim-close", "claimNo": "20261204-001", "policyNo": "Q20261118-M7L2G9", "description": "ABC-123 低複雜度",
  "items": [ { "kind": "CC", "amount": 5000 }, { "kind": "AC", "amount": 10000 } ] }
```
- 主檔：iclose 賠款號碼（SC…）、iclose_type 1、fstl 1 賠款、dclose 結案日、iclaim 立案編號、ipolicy1 保單號碼、fstl_sta **F 審過**、insure_type C、sys_source CAR
- 明細：強制險 → insure_kind 5111、任意險 → 5112（金額 0 的險類不寫）
- 同一立案編號重送只回原賠款號碼，不重複寫入
- 傳票開立：**理賠結案** 轉帳傳票（依賠案日）借 保險賠款 5111／5112、貸 應付保險賠款 2141（逐案），回寫理賠帳款檔 iacc／dacc
- 「傳票開立」視窗 **理賠帳款明細** 可查

### 傳票開立（右上「傳票開立」）

選日期區間（民國 7 碼，預設今天）→ **預覽** → **開立傳票**。已開過的帳款不會重開，可放心重複執行。

| 事件 | 依據 | 傳票 | 分錄 |
|---|---|---|---|
| 出單立帳 | 出單日 dplyend | 轉帳傳票（每天一張） | 借 應收保費（逐張保單）／貸 保費收入（依字軌彙總）、應付營業稅 |
| 收費沖銷 | frcvpay = P，繳費日 dpay | 收入傳票（每天一張） | 借 銀行存款（彙總）／貸 應收保費（逐張保單） |

- 營業稅為保費內含：稅額 = 保費 × 稅率 ÷ (1 + 稅率)，逐張四捨五入後彙總
- 強制汽車責任保險（CC）不列入營業稅銷售額，稅率 0
- 字軌未設定在 `gl_premium_map` 的帳款不開立，畫面會列出原因

### 登入與功能選單

- 登入頁 `/login`、功能選單 `/menu`；報價頁 `/` 未登入會導回登入頁（登入 12 小時有效）
- 身份別：公司業代、保經業代（使用代號 6 碼＋密碼 8 碼）；網投客戶（代號＝身分證前 2 碼、密碼＝身分證後 8 碼）
- 機器人驗證碼 4 位數字；業代密碼連續錯 5 次鎖定 15 分鐘
- 帳款檔、傳票、報價單查詢限業代使用
- Vercel 環境變數 **AUTH_SECRET**（自訂亂碼）；未設定時沿用 LEDGER_API_KEY
- 選單連結在 `public/menu.html` 最上方 `MENU`，網址變動改那裡

出單寫入帳款檔 ao_plyedr_prem：

| 登入身份 | iofficer 經辦人 | ibroker 經紀人 |
|---|---|---|
| 網投客戶、未從選單進入的汽車險網投 | ec9999 | 空白 |
| 公司業代 | 使用代號 | 空白 |
| 保經業代 | 使用代號 | 使用代號 |

從選單進入汽車險網投時，網址會帶一張業代憑證（`?sso=`），網投出單時原樣送回，住火系統驗證後寫入。

傳票開立時，出單立帳傳票回寫帳款檔 **iacc**＝傳票號碼、**dacc**＝開立傳票日。

**業代建檔（Neon → SQL Editor）**

```sql
-- 新增公司業代（保經業代把 'E' 改成 'B'）
INSERT INTO sys_users (user_type, user_code, user_name, pwd_hash)
VALUES ('E', 'E00001', '王小明', crypt('12345678', gen_salt('bf')));

UPDATE sys_users SET pwd_hash = crypt('新的8碼密碼', gen_salt('bf')) WHERE user_code = 'E00001';  -- 改密碼
UPDATE sys_users SET fail_count = 0, locked_until = NULL WHERE user_code = 'E00001';             -- 解除鎖定
UPDATE sys_users SET active = false WHERE user_code = 'E00001';                                 -- 停用
SELECT user_type, user_code, user_name, active, last_login_at FROM sys_users ORDER BY user_type, user_code;
```

## 五、修改費率

居家綜合險：
```sql
-- 財損費率
UPDATE plans SET prop_base_fee = 0, prop_rate = 0.25 WHERE code = 'HA';
-- 附加險保費（例：B式 傷害 200/800 萬）
UPDATE coverage_premiums SET premium = 600, estimated = false WHERE plan_code='HB' AND coverage_code='PA' AND value='200/800';
-- 新增選項（例：第三人責任 300/600 萬，三方案各加費 150 元）
INSERT INTO coverage_options VALUES ('TPL','300/600',false,2);
INSERT INTO coverage_premiums VALUES ('HA','TPL','300/600',150,false),('HB','TPL','300/600',150,false),('HC','TPL','300/600',150,false);
```

住火：
在 Neon（Vercel Storage → Open in Neon → Tables 或 SQL Editor）直接改：
```sql
-- 改成公司報備費率（每千元）
UPDATE building_grades SET fire_rate = 0.25 WHERE code = '1';
-- 或整體打折
UPDATE settings SET value = '0.6' WHERE key = 'fire_rate_factor';
```

## 六、資料來源
- 產險公會「臺灣地區住宅類建築造價參考表」114.01.01 實施版
- 住宅火災及地震基本保險費率表及短期費率表（產險公會）
- 金管會／住宅地震保險基金：住宅地震基本保險保額上限 150 萬、年保費 1,350 元
- 109.01.01 擴大住宅火險保障：自動附加動產 30%、最高 80 萬
- 火災保險業務統計規程：建築等級分特一、特二、頭等、二等、三等
