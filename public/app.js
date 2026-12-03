/* 住火地震暨居家綜合保險 報價系統 — 前端 */
(() => {
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  let REF = null;
  let lastCalc = null;
  let current = null; // 目前載入的報價單（DB 資料）
  let mode = 'new';   // new / edit / view

  // ── 小工具 ───────────────────────────────────────
  const fmt = (n) => Number(n || 0).toLocaleString('zh-TW');
  const num = (id) => Number($(id).value || 0);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function msg(text, ok = true) {
    const m = $('msg');
    m.textContent = text || '';
    m.className = 'msg ' + (text ? (ok ? 'ok' : 'err') : '');
  }

  async function api(path, body, method) {
    const opt = body === undefined ? { method: method || 'GET' } : {
      method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    };
    const res = await fetch(path, opt);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { toLogin(); throw new Error('請先登入'); }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function fillSelect(sel, items, valueKey, labelFn, selected) {
    sel.innerHTML = items.map((it) => `<option value="${esc(it[valueKey])}">${esc(labelFn(it))}</option>`).join('');
    if (selected !== undefined) sel.value = selected;
  }

  // 民國日期
  const toISO = (y, m, d) => (y && m && d ? `${Number(y) + 1911}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null);
  function setRoc(prefix, iso) {
    if (!iso) return;
    const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
    $(prefix + 'Y').value = y - 1911;
    $(prefix + 'M').value = m;
    $(prefix + 'D').value = d;
  }
  function rocText(iso) {
    if (!iso) return '';
    const [y, m, d] = String(iso).slice(0, 10).split('-');
    return `${Number(y) - 1911}/${m}/${d}`;
  }
  function addYear(iso) {
    const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
    return `${y + 1}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  function monthsBetween(s, e) {
    const a = new Date(s); const b = new Date(e);
    if (!s || !e || isNaN(a) || isNaN(b) || b <= a) return 0;
    let m = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
    if (b.getDate() > a.getDate()) m += 1;
    return Math.max(1, Math.min(12, m));
  }

  // 台灣身分證 / 居留證 / 統編檢核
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
    return digits.reduce((s, d, i) => s + d * w[i], 0) % 10 === 0;
  }

  const planOf = (code) => REF.plans.find((p) => p.code === code);
  const isHome = () => planOf($('planCode').value)?.kind === 'HOME';
  const covOptions = (code) => REF.coverageOptions.filter((o) => o.coverage_code === code).sort((a, b) => a.sort - b.sort);
  const defaultOpt = (code) => (covOptions(code).find((o) => o.is_default) || covOptions(code)[0] || {}).value;

  // ── 初始化 ───────────────────────────────────────
  const toLogin = () => location.replace('/login?next=' + encodeURIComponent(location.pathname));

  async function init() {
    // 未登入 → 登入頁；網投客戶不顯示帳款檔、傳票、報價單查詢（限業代）
    const me = await api('/api/auth?me=1');
    $('whoBadge').textContent = `${me.typeName} ${me.code}${me.name ? ' ' + me.name : ''}`;
    if (me.type === 'C') ['btnLedger', 'btnVoucher', 'btnQuery'].forEach((id) => { $(id).hidden = true; });
    document.documentElement.classList.remove('auth-pending');
    $('btnMenu').addEventListener('click', () => { location.href = '/menu'; });
    $('btnLogout').addEventListener('click', async () => {
      await api('/api/auth', { action: 'logout' }).catch(() => {});
      location.replace('/login');
    });

    const [ref, health] = await Promise.all([api('/api/refdata'), api('/api/health')]);
    REF = ref;
    const badge = $('dbBadge');
    badge.textContent = health.db === 'neon' ? 'Neon DB' : '記憶體模式';
    badge.className = 'badge ' + health.db;

    fillSelect($('planCode'), ref.plans, 'code', (p) => `${p.code}:${p.name}`, ref.plans[0]?.code);
    const zipLabel = (z) => `${z.zip}:${z.county}${z.district}`;
    $$('.zip-select').forEach((s) => fillSelect(s, ref.zips, 'zip', zipLabel, '100'));
    fillSelect($('structureCode'), ref.structures, 'code', (s) => `${s.code}:${s.name}`, '02');
    fillSelect($('roofCode'), ref.roofs, 'code', (s) => `${s.code}:${s.name}`, '01');
    fillSelect($('gradeCode'), ref.grades, 'code', (g) => `${g.code}:${g.name}`, '1');
    fillSelect($('decorationPerPing'), ref.settings.decoration_options.split(',').map((v) => ({ v })), 'v', (o) => fmt(o.v), '0');
    $$('select.nat').forEach((s) => fillSelect(s, ref.nationalities, 'code', (n) => `${n.code}:${n.name}`, '158'));
    fillSelect($('bankPicker'), [{ code: '', name: '— 請選擇銀行 —' }, ...ref.banks], 'code', (b) => (b.code ? `${b.code} ${b.name}` : b.name));
    fillSelect($('cov_TPL_value'), covOptions('TPL'), 'value', (o) => o.value, defaultOpt('TPL'));
    ref.status1.forEach((s) => $('qmS1').insertAdjacentHTML('beforeend', `<option>${esc(s)}</option>`));
    ref.status2.forEach((s) => $('qmS2').insertAdjacentHTML('beforeend', `<option>${esc(s)}</option>`));

    const lf = (n) => ref.ledgerFields.find((f) => f.name === n);
    Object.entries(lf('ftype').codes).forEach(([k, v]) => $('lmFtype').insertAdjacentHTML('beforeend', `<option value="${esc(k)}">${esc(k)}:${esc(v)}</option>`));
    Object.entries(lf('frcvpay').codes).forEach(([k, v]) => $('lmFrcv').insertAdjacentHTML('beforeend', `<option value="${esc(k)}">${esc(k)}:${esc(v)}</option>`));

    buildRiders();
    resetForm();
    bind();
  }

  /** 附加險列：依 coverages 資料表產生 */
  function buildRiders() {
    const rows = REF.coverages.filter((c) => !c.required).map((c) => {
      const right = c.calc === 'RATE_PROP'
        ? `<input id="cov_${c.code}_value" class="num w8 follow-prop" readonly tabindex="-1" title="保額跟隨財物損害保險保額"> 萬元`
        : `${c.sum_label ? `<span class="muted">${esc(c.sum_label)}</span> ` : ''}<select id="cov_${c.code}_value" class="w8"></select> 萬元`;
      return `<tr>
        <th class="rider-name"><label><input type="checkbox" id="cov_${c.code}_on"> ${esc(c.name)}</label></th>
        <td>${right}</td>
      </tr>`;
    });
    $('riderBody').innerHTML = rows.join('');
    REF.coverages.filter((c) => !c.required && c.calc === 'TABLE').forEach((c) => {
      fillSelect($(`cov_${c.code}_value`), covOptions(c.code), 'value', (o) => o.value, defaultOpt(c.code));
    });
  }

  function syncFollowProp() {
    $$('.follow-prop').forEach((el) => { el.value = $('propSumWan').value || 0; });
  }

  function resetRiders() {
    REF.coverages.filter((c) => !c.required).forEach((c) => {
      $(`cov_${c.code}_on`).checked = Boolean(c.default_on);
      if (c.calc === 'TABLE') $(`cov_${c.code}_value`).value = defaultOpt(c.code);
    });
    $('cov_TPL_value').value = defaultOpt('TPL');
    syncFollowProp();
  }

  function applyPlanVisibility() {
    const home = isHome();
    $$('.fire-only').forEach((el) => el.classList.toggle('hidden', home));
    $$('.home-only').forEach((el) => el.classList.toggle('hidden', !home));
  }

  function defaultPeriod() {
    const now = new Date(Date.now() + 8 * 3600e3);
    const s = now.toISOString().slice(0, 10);
    setRoc('s', s);
    setRoc('e', addYear(s));
    updateMonths();
  }
  function periodISO() {
    return { start: toISO($('sY').value, $('sM').value, $('sD').value), end: toISO($('eY').value, $('eM').value, $('eD').value) };
  }
  function updateMonths() {
    const { start, end } = periodISO();
    $('periodMonths').value = monthsBetween(start, end) || '';
  }
  function updateRegionHint() {
    const z = REF.zips.find((x) => x.zip === $('locationZip').value);
    $('regionHint').textContent = z ? `造價表第 ${z.cost_region} 區` : '';
  }
  function suggestGradeLocal() {
    const s = REF.structures.find((x) => x.code === $('structureCode').value);
    const r = REF.roofs.find((x) => x.code === $('roofCode').value);
    if (!s) return;
    $('gradeCode').value = String(Math.min(5, Number(s.default_grade) + Number(r?.grade_shift || 0)));
    $('gradeHint').textContent = '(依構造建議，可人工調整)';
  }

  // ── 表單 <-> 物件 ─────────────────────────────────
  function readPerson(who) {
    const box = document.querySelector(`table[data-who="${who}"]`);
    const o = {};
    box.querySelectorAll('[data-f]').forEach((el) => { o[el.dataset.f] = el.value.trim(); });
    o.pep = box.querySelector(`input[name="${who}_pep"]:checked`).value;
    o.job = box.querySelector(`input[name="${who}_job"]:checked`).value;
    return o;
  }
  function writePerson(who, o = {}) {
    const box = document.querySelector(`table[data-who="${who}"]`);
    box.querySelectorAll('[data-f]').forEach((el) => {
      if (o[el.dataset.f] !== undefined) el.value = o[el.dataset.f];
    });
    if (o.pep) box.querySelector(`input[name="${who}_pep"][value="${o.pep}"]`).checked = true;
    if (o.job) box.querySelector(`input[name="${who}_job"][value="${o.job}"]`).checked = true;
  }

  function readCoverages() {
    const out = { TPL: { on: true, value: $('cov_TPL_value').value } };
    REF.coverages.filter((c) => !c.required).forEach((c) => {
      out[c.code] = { on: $(`cov_${c.code}_on`).checked, value: c.calc === 'TABLE' ? $(`cov_${c.code}_value`).value : null };
    });
    return out;
  }
  function writeCoverages(sel) {
    resetRiders();
    REF.coverages.filter((c) => !c.required).forEach((c) => { $(`cov_${c.code}_on`).checked = false; });
    for (const [code, v] of Object.entries(sel || {})) {
      if (code === 'TPL') { if (v.value) $('cov_TPL_value').value = v.value; continue; }
      if (!$(`cov_${code}_on`)) continue;
      $(`cov_${code}_on`).checked = Boolean(v.on);
      if (v.value && $(`cov_${code}_value`).tagName === 'SELECT') $(`cov_${code}_value`).value = v.value;
    }
    syncFollowProp();
  }

  function collect() {
    const { start, end } = periodISO();
    return {
      quoteNo: $('quoteNo').value || null,
      prevQuoteNo: $('prevQuoteNo').value || null,
      planCode: $('planCode').value,
      locationZip: $('locationZip').value,
      totalFloors: num('totalFloors') || null,
      areaPing: num('areaPing') || null,
      buildYear: num('buildYear') || null,
      structureCode: $('structureCode').value,
      roofCode: $('roofCode').value,
      gradeCode: $('gradeCode').value,
      decorationPerPing: isHome() ? 0 : num('decorationPerPing'),
      buildingSumWan: num('buildingSumWan'),
      movableAddWan: num('movableAddWan'),
      propSumWan: num('propSumWan'),
      eqAlready: $('eqAlready').checked,
      coverages: readCoverages(),
      insured: readPerson('insured'),
      applicant: readPerson('applicant'),
      propertyZip: $('propertyZip').value,
      propertyAddr: $('propertyAddr').value.trim(),
      mailZip: $('mailZip').value,
      mailAddr: $('mailAddr').value.trim(),
      eDoc: $('eDoc').checked,
      periodStart: start,
      periodEnd: end,
      mortgageeBank: $('mortgageeBank').value.trim(),
      mortgageeName: $('mortgageeName').value.trim(),
    };
  }

  // ── 試算結果 ─────────────────────────────────────
  function renderCalc(c) {
    lastCalc = c;
    const n = c.lines.length;
    $('resultBody').innerHTML = c.lines.map((l, i) => `
      <tr>
        ${i === 0 ? `<th rowspan="${n}" class="target">${esc(c.targetName).replace('暨', '暨<br>')}</th>` : ''}
        <td>${esc(l.name)}</td>
        <td class="r">${esc(l.sumText)}${l.subText ? `<div class="muted small">${esc(l.subText)}</div>` : ''}</td>
        <td class="r">${l.includedText ? `<span class="note">${esc(l.includedText)}</span>` : `<b class="money">${fmt(l.premium)}</b> 元`}</td>
        ${i === 0 ? `<td rowspan="${n}" class="r total"><b class="money">${fmt(c.totalPremium)}</b> 元</td>` : ''}
      </tr>`).join('');
    const d = c.detail;
    $('calcDetail').innerHTML = c.kind === 'FIRE'
      ? `火險：${esc(d.gradeName)} 費率 ${d.fireRatePerMille}‰${d.fireRateFactor !== 1 ? `（係數 ${d.fireRateFactor}）` : ''}，全年 ${fmt(d.fireAnnual)} 元 × 短期 ${d.fireShortPct}%<br>`
        + `地震：保額依${esc(d.eqBasis)}（上限 150 萬），全年 ${fmt(d.eqAnnual)} 元 × 短期 ${d.eqShortPct}%　保險期間 ${d.periodMonths} 個月`
      : `${esc(d.planName)}：財損 ${d.propBaseFee ? `${fmt(d.propBaseFee)} 元 + ` : ''}保額 × ${d.propRate}‰，居家各險 × 短期 ${d.homeShortPct}%<br>`
        + (c.eqAlready ? '已投保住宅地震險，不另計基本地震保費' : `地震：保額依${esc(d.eqBasis)}（上限 150 萬）× 短期 ${d.eqShortPct}%`)
        + `　保險期間 ${d.periodMonths} 個月`;
  }
  function clearCalc() {
    lastCalc = null;
    $('resultBody').innerHTML = '<tr><td colspan="5" class="muted center">請按「建議保額」或「保費計算」</td></tr>';
    $('calcDetail').textContent = '';
  }

  // ── 狀態 / 模式 ───────────────────────────────────
  function renderStatus(q) {
    $('statusText').innerHTML = q
      ? `<span class="tag s1">${esc(q.status1)}</span><span class="tag s2">${esc(q.status2)}</span>`
        + (q.policy_no ? `<span class="tag pol">保單號碼 ${esc(q.policy_no)}</span>` : '')
      : '';
    const canIssue = Boolean(q && q.status1 === '已要保' && !q.policy_no);
    $('btnIssue').disabled = !canIssue;
    $('btnIssue').title = canIssue ? '' : (q?.policy_no ? '已出單' : '需先確認要保');
    const notIssued = Boolean(q && !q.policy_no && q.status1 !== '已出單');
    $('btnEdit').classList.toggle('hidden', !(notIssued && mode === 'view'));
    $('btnDelete').classList.toggle('hidden', !notIssued);
    const canPay = Boolean(q && q.status1 === '已出單' && q.policy_no && q.status2 === '未繳費');
    $('btnPay').disabled = !canPay;
    $('btnPay').title = canPay ? '' : (q?.policy_no ? `繳費狀態：${q.status2}` : '需先出單');
  }

  /** view：唯讀檢視（查詢或非報價中）；edit/new：可編輯 */
  function setMode(m, note) {
    mode = m;
    const ro = m === 'view';
    $$('#f input, #f select, #f button').forEach((el) => {
      if (['quoteNo', 'prevQuoteNo', 'periodMonths', 'btnIssue', 'btnPay', 'btnEdit', 'btnDelete'].includes(el.id) || el.classList.contains('follow-prop')) return;
      el.disabled = ro;
    });
    $('btnSave').classList.toggle('hidden', ro);
    $('btnConfirm').classList.toggle('hidden', ro);
    const notIssued = Boolean(current && !current.policy_no && current.status1 !== '已出單');
    $('btnEdit').classList.toggle('hidden', !(ro && notIssued));
    $('btnDelete').classList.toggle('hidden', !notIssued);
    const banner = $('modeBanner');
    banner.classList.toggle('hidden', !note);
    banner.textContent = note || '';
  }

  async function withBusy(btn, fn) {
    btn.disabled = true;
    try { await fn(); } catch (e) { msg(e.message, false); } finally {
      if (btn.id === 'btnIssue' || btn.id === 'btnPay') renderStatus(current);
      else if (mode !== 'view' || !btn.closest('#f')) btn.disabled = false;
    }
  }

  function resetForm() {
    $('f').reset();
    current = null;
    ['quoteNo', 'prevQuoteNo', 'loadKey'].forEach((id) => { $(id).value = ''; });
    $('planCode').value = REF.plans[0]?.code;
    $$('.zip-select').forEach((s) => { s.value = '100'; });
    $('structureCode').value = '02'; $('roofCode').value = '01'; $('gradeCode').value = '1';
    $('decorationPerPing').value = '0';
    $$('select.nat').forEach((s) => { s.value = '158'; });
    $('gradeHint').textContent = '';
    resetRiders();
    applyPlanVisibility();
    clearCalc(); defaultPeriod(); updateRegionHint(); renderStatus(null);
    setMode('new');
    msg('');
  }

  // ── 事件 ─────────────────────────────────────────
  function bind() {
    $('planCode').addEventListener('change', () => { applyPlanVisibility(); clearCalc(); msg(''); });
    $('locationZip').addEventListener('change', () => {
      updateRegionHint();
      $('propertyZip').value = $('locationZip').value;
    });
    $('structureCode').addEventListener('change', suggestGradeLocal);
    $('roofCode').addEventListener('change', suggestGradeLocal);
    $('gradeCode').addEventListener('change', () => { $('gradeHint').textContent = ''; });
    $('propSumWan').addEventListener('input', syncFollowProp);

    const ratio = Number(REF.settings.ping_to_m2) || 3.30579;
    $('btnConvert').addEventListener('click', () => {
      if (num('areaPing') > 0) $('areaM2').value = (num('areaPing') * ratio).toFixed(2);
      else if (num('areaM2') > 0) $('areaPing').value = (num('areaM2') / ratio).toFixed(2);
    });
    $('areaM2').addEventListener('change', () => { if (num('areaM2') > 0) $('areaPing').value = (num('areaM2') / ratio).toFixed(2); });

    $('btnSuggest').addEventListener('click', () => withBusy($('btnSuggest'), async () => {
      msg('');
      const s = await api('/api/suggest', collect());
      if (isHome()) {
        $('propSumWan').value = s.suggestedBuildingWan;
        syncFollowProp();
      } else {
        $('buildingSumWan').value = s.suggestedBuildingWan;
        if (s.suggestedGrade) $('gradeCode').value = s.suggestedGrade;
      }
      renderCalc(await api('/api/calc', collect()));
      msg(`建議保額 ${fmt(s.suggestedBuildingWan)} 萬元＝本體 ${fmt(s.bodyCost)}（${s.basis}）${s.decoration ? `＋裝潢 ${fmt(s.decoration)}` : ''}`);
    }));

    $('btnCalc').addEventListener('click', () => withBusy($('btnCalc'), async () => {
      msg('');
      renderCalc(await api('/api/calc', collect()));
    }));

    $('btnSameInsured').addEventListener('click', () => {
      const o = readPerson('insured');
      delete o.relation;
      writePerson('applicant', o);
      document.querySelector('table[data-who="insured"] [data-f="relation"]').value = '本人';
    });
    $('btnSameAddr').addEventListener('click', () => {
      $('mailZip').value = $('propertyZip').value;
      $('mailAddr').value = $('propertyAddr').value;
    });

    ['sY', 'sM', 'sD', 'eY', 'eM', 'eD'].forEach((id) => $(id).addEventListener('input', updateMonths));
    ['sY', 'sM', 'sD'].forEach((id) => $(id).addEventListener('change', () => {
      const { start } = periodISO();
      if (!start) return;
      setRoc('e', addYear(start));
      updateMonths();
    }));

    $('btnBank').addEventListener('click', () => $('bankPicker').classList.toggle('hidden'));
    $('bankPicker').addEventListener('change', () => {
      const b = REF.banks.find((x) => x.code === $('bankPicker').value);
      if (b) { $('mortgageeBank').value = b.code; $('mortgageeName').value = b.name; }
      $('bankPicker').classList.add('hidden');
    });
    $('mortgageeBank').addEventListener('change', () => {
      const b = REF.banks.find((x) => x.code === $('mortgageeBank').value.trim());
      if (b) $('mortgageeName').value = b.name;
    });

    $$('[data-f="id_no"]').forEach((el) => el.addEventListener('blur', () => {
      el.value = el.value.toUpperCase();
      el.classList.toggle('invalid', Boolean(el.value) && !validId(el.value));
    }));

    $('btnLoadPrev').addEventListener('click', () => withBusy($('btnLoadPrev'), loadPrevious));
    $('btnSave').addEventListener('click', () => withBusy($('btnSave'), () => save('save')));
    $('btnConfirm').addEventListener('click', () => withBusy($('btnConfirm'), () => save('confirm')));

    // 右上角
    $('btnClear').addEventListener('click', () => {
      if (!confirm('確定清除畫面所有資料？')) return;
      resetForm();
    });
    $('btnQuery').addEventListener('click', openQuery);
    $('btnPrint').addEventListener('click', printQuote);
    $('btnLedger').addEventListener('click', openLedger);
    $('btnVoucher').addEventListener('click', openVoucher);
    $('vmPreview').addEventListener('click', () => withBusy($('vmPreview'), previewVouchers));
    $('vmCreate').addEventListener('click', () => withBusy($('vmCreate'), createVouchers));
    $('vmList').addEventListener('click', () => withBusy($('vmList'), listVouchers));
    $('vmBank').addEventListener('click', () => withBusy($('vmBank'), listBank));
    $('vmSusp').addEventListener('click', () => withBusy($('vmSusp'), listSuspense));
    $('vmClaims').addEventListener('click', () => withBusy($('vmClaims'), listClaims));
    $('vmBody').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-vno]');
      if (b) openVoucherDetail(b.dataset.vno).catch((err) => alert(err.message));
    });
    $('btnIssue').addEventListener('click', () => withBusy($('btnIssue'), issuePolicy));
    $('btnPay').addEventListener('click', openPay);
    $('btnEdit').addEventListener('click', editCurrent);
    $('btnDelete').addEventListener('click', () => withBusy($('btnDelete'), deleteCurrent));
    $('payOk').addEventListener('click', () => withBusy($('payOk'), payPolicy));

    // 帳款檔
    $$('[data-close]').forEach((b) => b.addEventListener('click', () => $(b.dataset.close).classList.add('hidden')));
    ['ledgerModal', 'ledgerDetail', 'voucherModal', 'voucherDetail', 'payModal'].forEach((id) => $(id).addEventListener('click', (e) => { if (e.target.id === id) $(id).classList.add('hidden'); }));
    $('lmSearch').addEventListener('click', loadLedger);
    $('lmKw').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadLedger(); });
    $('lmFtype').addEventListener('change', loadLedger);
    $('lmFrcv').addEventListener('change', loadLedger);
    $('lmBody').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-id]');
      if (b) openLedgerDetail(b.dataset.id).catch((err) => alert(err.message));
    });

    // 查詢視窗
    $('qmClose').addEventListener('click', closeQuery);
    $('queryModal').addEventListener('click', (e) => { if (e.target.id === 'queryModal') closeQuery(); });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const open = ['payModal', 'voucherDetail', 'voucherModal', 'ledgerDetail', 'ledgerModal', 'queryModal'].find((id) => !$(id).classList.contains('hidden'));
      if (open) $(open).classList.add('hidden');
    });
    $('qmSearch').addEventListener('click', loadList);
    $('qmKw').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadList(); });
    $('qmS1').addEventListener('change', loadList);
    $('qmS2').addEventListener('change', loadList);
    $('qmBody').addEventListener('click', onListClick);
  }

  // ── 載入報價單到畫面 ─────────────────────────────
  function fillFromQuote(q, asRenewal) {
    $('quoteNo').value = asRenewal ? '' : q.quote_no;
    $('prevQuoteNo').value = asRenewal ? q.quote_no : (q.prev_quote_no || '');
    $('planCode').value = planOf(q.plan_code) ? q.plan_code : 'HF';
    applyPlanVisibility();
    $('locationZip').value = q.location_zip || '100';
    $('totalFloors').value = q.total_floors || '';
    $('areaPing').value = q.area_ping ? Number(q.area_ping) : '';
    $('areaM2').value = '';
    $('buildYear').value = q.build_year || '';
    $('structureCode').value = q.structure_code || '02';
    $('roofCode').value = q.roof_code || '01';
    $('gradeCode').value = q.grade_code || '1';
    $('decorationPerPing').value = String(q.decoration_per_ping || 0);
    $('buildingSumWan').value = Math.round(Number(q.building_sum || 0) / 10000);
    $('movableAddWan').value = Math.round(Number(q.movable_add_sum || 0) / 10000);
    $('propSumWan').value = Math.round(Number(q.prop_sum || 0) / 10000);
    $('eqAlready').checked = Boolean(q.eq_already);
    writeCoverages(q.coverages);
    writePerson('insured', q.insured || {});
    writePerson('applicant', q.applicant || {});
    $('propertyZip').value = q.property_zip || q.location_zip || '100';
    $('propertyAddr').value = q.property_addr || '';
    $('mailZip').value = q.mail_zip || '100';
    $('mailAddr').value = q.mail_addr || '';
    $('mortgageeBank').value = q.mortgagee_bank || '';
    $('mortgageeName').value = q.mortgagee_name || '';
    if (asRenewal && q.period_end) {
      setRoc('s', q.period_end);
      setRoc('e', addYear(q.period_end));
    } else {
      setRoc('s', q.period_start); setRoc('e', q.period_end);
    }
    updateMonths(); updateRegionHint();
    $('gradeHint').textContent = '';
  }

  async function loadPrevious() {
    const key = $('loadKey').value.trim();
    if (!key) throw new Error('請輸入前期報價單號或身分證統編');
    const q = await api('/api/quotes?q=' + encodeURIComponent(key));
    fillFromQuote(q, true);
    current = null;
    renderStatus(null);
    setMode('new');
    renderCalc(await api('/api/calc', collect()));
    msg(`已載入前期資料 ${q.quote_no}，保險期間已順延一年，請確認後儲存`);
  }

  async function openQuote(no, wantEdit) {
    const q = await api('/api/quotes?no=' + encodeURIComponent(no));
    fillFromQuote(q, false);
    current = q;
    renderStatus(q);
    const issued = Boolean(q.policy_no || q.status1 === '已出單');
    const editable = wantEdit && !issued;
    setMode(editable ? 'edit' : 'view',
      editable ? '' : `檢視模式：報價單 ${q.quote_no}（${q.status1}／${q.status2}）。${issued
        ? (q.status2 === '未繳費' ? '已出單，可按下方「確認繳費」。' : '已出單，不可修改。')
        : (q.status1 === '已要保' ? '可按下方「確認出單」，或「修改」、「刪除」。' : '可按下方「修改」或「刪除」。')}`);
    try { renderCalc(await api('/api/calc', collect())); } catch (e) { clearCalc(); }
    msg(editable ? `已載入報價單 ${q.quote_no}，可修改後儲存` : '');
  }

  async function save(action) {
    const d = collect();
    if (action === 'confirm') {
      if (!d.insured.name) throw new Error('請填寫被保險人姓名');
      if (!validId(d.insured.id_no)) throw new Error('被保險人身分證統編檢核錯誤');
      if (!d.applicant.name) throw new Error('請填寫要保人姓名');
      if (!validId(d.applicant.id_no)) throw new Error('要保人身分證統編檢核錯誤');
      for (const who of ['insured', 'applicant']) {
        if (d[who].birthday && !/^\d{7}$/.test(d[who].birthday)) throw new Error('生日格式應為 CYYMMDD，例：0750315');
      }
      if (!d.propertyAddr || !d.mailAddr) throw new Error('請填寫標的物地址及通訊地址');
      if (!confirm('確認要保後，報價單將轉為「已要保」，之後不可再修改。確定送出？')) return;
    } else if (!d.applicant.name) {
      throw new Error('儲存報價單至少需填寫要保人姓名');
    }
    d.action = action;
    const r = await api('/api/quotes', d);
    current = r.quote;
    $('quoteNo').value = r.quote.quote_no;
    renderCalc(r.calc);
    renderStatus(r.quote);
    if (action === 'confirm') {
      setMode('view', `報價單 ${r.quote.quote_no} 已確認要保（已要保／${r.quote.status2}）。按右上「清除畫面」可開新報價。`);
      msg(`已確認要保，報價單號 ${r.quote.quote_no}，總保費 ${fmt(r.calc.totalPremium)} 元`);
    } else {
      setMode('edit');
      msg(`已儲存，報價單號 ${r.quote.quote_no}，總保費 ${fmt(r.calc.totalPremium)} 元`);
    }
  }

  // ── 列印報價單 ───────────────────────────────────
  async function printQuote() {
    if (!lastCalc) {
      try { renderCalc(await api('/api/calc', collect())); } catch (e) { msg('列印前請先完成保費計算：' + e.message, false); return; }
    }
    const no = $('quoteNo').value;
    $('printInfo').textContent = `${no ? `報價單號：${no}　` : '（未儲存報價）　'}列印時間：${new Date().toLocaleString('zh-TW', { hour12: false })}`;
    window.print();
  }

  // ── 查詢報價單一覽表 ─────────────────────────────
  function openQuery() {
    $('queryModal').classList.remove('hidden');
    $('qmKw').focus();
    loadList();
  }
  function closeQuery() { $('queryModal').classList.add('hidden'); }

  async function loadList() {
    const p = new URLSearchParams({ kw: $('qmKw').value.trim(), status1: $('qmS1').value, status2: $('qmS2').value });
    $('qmBody').innerHTML = '<tr><td colspan="13" class="center muted">查詢中…</td></tr>';
    try {
      const rows = await api('/api/quotes?' + p.toString());
      $('qmCount').textContent = `共 ${rows.length} 筆`;
      $('qmBody').innerHTML = rows.length ? rows.map((r) => {
        const editable = r.status1 !== '已出單'; // 報價中、已要保（未出單）可修改／刪除
        return `<tr>
          <td>${esc(r.quote_no)}</td>
          <td>${esc(r.applicant_name)}</td>
          <td>${rocText(r.period_start)}</td>
          <td>${rocText(r.period_end)}</td>
          <td class="r">${fmt(r.fire_premium)}</td>
          <td class="r">${fmt(r.eq_premium)}</td>
          <td class="r">${fmt(r.home_premium)}</td>
          <td class="r"><b>${fmt(r.total_premium)}</b></td>
          <td><span class="tag s1">${esc(r.status1)}</span></td>
          <td><span class="tag s2">${esc(r.status2)}</span></td>
          <td><button type="button" data-act="view" data-no="${esc(r.quote_no)}">查詢</button></td>
          <td><button type="button" data-act="edit" data-no="${esc(r.quote_no)}" ${editable ? '' : 'disabled title="已出單不可修改"'}>修改</button></td>
          <td><button type="button" data-act="del" data-no="${esc(r.quote_no)}" class="danger" ${editable ? '' : 'disabled title="已出單不可刪除"'}>刪除</button></td>
        </tr>`;
      }).join('') : '<tr><td colspan="13" class="center muted">查無資料</td></tr>';
    } catch (e) {
      $('qmBody').innerHTML = `<tr><td colspan="13" class="center err">${esc(e.message)}</td></tr>`;
    }
  }

  async function onListClick(e) {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const no = btn.dataset.no;
    try {
      if (btn.dataset.act === 'del') {
        if (!confirm(`確定刪除報價單 ${no}？`)) return;
        await api('/api/quotes?no=' + encodeURIComponent(no), undefined, 'DELETE');
        if ($('quoteNo').value === no) resetForm();
        await loadList();
        return;
      }
      await openQuote(no, btn.dataset.act === 'edit');
      closeQuery();
    } catch (err) {
      alert(err.message);
    }
  }

  // ── 確認出單 ─────────────────────────────────────
  async function issuePolicy() {
    if (!current || current.status1 !== '已要保') throw new Error('需先「確認要保」才能出單');
    if (!confirm(`確定將報價單 ${current.quote_no} 出單？\n出單後將寫入保批單帳款檔，報價單轉為「已出單」。`)) return;
    const r = await api('/api/issue', { quoteNo: current.quote_no });
    current = r.quote;
    renderStatus(current);
    setMode('view', `報價單 ${current.quote_no} 已出單，保單號碼 ${r.policyNo}（已出單／${current.status2}）。可於右上「帳款檔查詢」查看帳款資料。`);
    msg(`出單成功，保單號碼 ${r.policyNo}，保費 ${fmt(r.ledger.mprem)} 元已寫入帳款檔`);
  }

  // ── 查詢後修改／刪除 ──────────────────────────────
  function editCurrent() {
    if (!current) return;
    setMode('edit', current.status1 === '已要保' ? `修改已要保的報價單 ${current.quote_no}：按「儲存報價單」會回到報價中，需再「確認要保」才能出單。` : '');
    renderStatus(current);
    msg(`報價單 ${current.quote_no} 修改中，改完請按「儲存報價單」或「確認要保」`);
  }

  async function deleteCurrent() {
    if (!current) return;
    if (!confirm(`確定刪除報價單 ${current.quote_no}？`)) return;
    await api('/api/quotes?no=' + encodeURIComponent(current.quote_no), undefined, 'DELETE');
    const no = current.quote_no;
    resetForm();
    msg(`報價單 ${no} 已刪除`);
  }

  // ── 確認繳費（虛擬收費）───────────────────────────
  function openPay() {
    if (!current || !current.policy_no) return;
    $('payPolicy').textContent = current.policy_no;
    $('payName').textContent = (current.insured && current.insured.name) || (current.applicant && current.applicant.name) || '';
    $('payAmt').textContent = fmt(current.total_premium) + ' 元';
    $('payModal').classList.remove('hidden');
  }

  async function payPolicy() {
    const payCond = document.querySelector('input[name=payCond]:checked').value;
    const r = await api('/api/issue', { action: 'pay', quoteNo: current.quote_no, payCond });
    current = r.quote;
    $('payModal').classList.add('hidden');
    renderStatus(current);
    setMode('view', `保單 ${current.policy_no} 已繳費，收費單號 ${r.receiptNo}（已出單／已繳費）。可於右上「傳票開立」開立收入傳票。`);
    msg(`繳費完成，收費單號 ${r.receiptNo}，保費 ${fmt(r.ledger.mprem)} 元`);
  }

  // ── 帳款檔查詢 ───────────────────────────────────
  const rocCompact = (iso) => {
    if (!iso) return '';
    const [y, m, d] = String(iso).slice(0, 10).split('-');
    return `${Number(y) - 1911}${m}${d}`;
  };
  const ledgerField = (name) => REF.ledgerFields.find((f) => f.name === name);
  const codeText = (name, v) => {
    const c = ledgerField(name)?.codes;
    return v && c && c[v] ? `${v}:${c[v]}` : (v ?? '');
  };

  function openLedger() {
    $('ledgerModal').classList.remove('hidden');
    $('lmKw').focus();
    loadLedger();
  }

  async function loadLedger() {
    const p = new URLSearchParams({ kw: $('lmKw').value.trim(), ftype: $('lmFtype').value, frcvpay: $('lmFrcv').value });
    $('lmBody').innerHTML = '<tr><td colspan="14" class="center muted">查詢中…</td></tr>';
    try {
      const rows = await api('/api/ledger?' + p.toString());
      $('lmCount').textContent = `共 ${rows.length} 筆`;
      $('lmBody').innerHTML = rows.length ? rows.map((r) => `<tr>
          <td><b>${esc(r.ipolicy1)}</b></td>
          <td>${esc(r.quote_no)}</td>
          <td>${esc(r.nassured)}</td>
          <td>${esc(codeText('insure_type', r.insure_type))}</td>
          <td>${rocCompact(r.dplyend)}</td>
          <td>${esc(codeText('ftype', r.ftype))}</td>
          <td>${esc(r.isub)}</td>
          <td class="r"><b>${fmt(r.mprem)}</b></td>
          <td>${esc(r.icur)}</td>
          <td>${rocCompact(r.dbegin)}</td>
          <td>${rocCompact(r.dend)}</td>
          <td>${esc(codeText('fcommit', r.fcommit))}</td>
          <td><span class="tag s2">${esc(codeText('frcvpay', r.frcvpay))}</span></td>
          <td><button type="button" data-id="${esc(r.id)}">內容</button></td>
        </tr>`).join('') : '<tr><td colspan="14" class="center muted">查無資料</td></tr>';
    } catch (e) {
      $('lmBody').innerHTML = `<tr><td colspan="14" class="center err">${esc(e.message)}</td></tr>`;
    }
  }

  async function openLedgerDetail(id) {
    const r = await api('/api/ledger?id=' + encodeURIComponent(id));
    $('ldTitle').textContent = `帳款檔內容　${r.ipolicy1}`;
    $('ldBody').innerHTML = REF.ledgerFields.map((f) => {
      const v = r[f.name];
      let text;
      if (f.type === 'DATE') text = rocCompact(v);
      else if (f.type.startsWith('DECIMAL')) {
        const scale = Number((f.type.match(/,(\d+)\)/) || [])[1] || 0);
        text = Number(v || 0).toLocaleString('zh-TW', { minimumFractionDigits: scale, maximumFractionDigits: scale });
      } else if (f.type === 'INTEGER' || f.type === 'SMALLINT') text = String(v ?? 0);
      else text = codeText(f.name, v);
      const filled = /^(DECIMAL|INTEGER|SMALLINT)/.test(f.type) ? Number(v) !== 0 : Boolean(v);
      return `<tr class="${filled ? 'filled' : ''}">
        <td class="center">${f.seq}</td><td class="code">${esc(f.name)}</td><td>${esc(f.label)}</td>
        <td class="code">${esc(f.type)}</td><td class="val">${esc(text)}</td></tr>`;
    }).join('');
    $('ledgerDetail').classList.remove('hidden');
  }

  // ── 傳票開立 ─────────────────────────────────────
  const todayRoc = () => rocCompact(new Date(Date.now() + 8 * 3600 * 1000).toISOString());
  const vRange = () => {
    const from = $('vmFrom').value.trim(), to = $('vmTo').value.trim() || from;
    if (!/^\d{7}$/.test(from) || !/^\d{7}$/.test(to)) throw new Error('請輸入民國年月日 7 碼，例 1151121');
    return { from, to };
  };
  const vNote = (text, err) => { $('vmNote').textContent = text; $('vmNote').className = 'vm-note' + (err ? ' err' : ''); };

  function openVoucher() {
    if (!$('vmFrom').value) { $('vmFrom').value = todayRoc(); $('vmTo').value = todayRoc(); }
    vNote('選擇日期區間後按「預覽」確認內容，再按「開立傳票」。');
    $('vmBody').innerHTML = '';
    $('voucherModal').classList.remove('hidden');
  }

  function voucherCard(v, withBtn) {
    const lines = v.lines.map((l) => `<tr>
        <td class="center">${l.line_no}</td><td class="code">${esc(l.account_code)}</td><td>${esc(l.account_name)}</td>
        <td class="r">${l.dr ? fmt(l.dr) : ''}</td><td class="r">${l.cr ? fmt(l.cr) : ''}</td>
        <td>${esc(l.ipolicy1)}</td><td>${esc(l.memo)}</td></tr>`).join('');
    return `<div class="voucher">
      <div class="voucher-head">
        <b>${esc(v.voucher_no || '（預覽，開立時給號）')}</b>
        <span class="vkind ${esc(v.vtype)}">${esc(v.vkind)}</span>
        <span>傳票日期 ${rocCompact(v.vdate)}</span><span>${esc(v.summary)}</span>
        ${withBtn ? `<button type="button" data-vno="${esc(v.voucher_no)}">內容</button>` : ''}
      </div>
      <table class="list">
        <thead><tr><th>項次</th><th>科目代碼</th><th>科目名稱</th><th class="r">借方</th><th class="r">貸方</th><th>保單號碼</th><th>摘要</th></tr></thead>
        <tbody>${lines}<tr class="total"><td colspan="3" class="r">合計</td>
          <td class="r">${fmt(v.totalDr ?? v.total_dr)}</td><td class="r">${fmt(v.totalCr ?? v.total_cr)}</td><td colspan="2"></td></tr></tbody>
      </table></div>`;
  }

  const skippedHtml = (sk) => (sk.length ? `<div class="vm-note err">以下帳款未開立：${sk.map((x) => esc(`${x.ipolicy1}（${x.reason}）`)).join('、')}</div>` : '');

  async function previewVouchers() {
    try {
      const { from, to } = vRange();
      const r = await api(`/api/vouchers?preview=1&from=${from}&to=${to}`);
      vNote(r.vouchers.length ? `預覽：將開立 ${r.vouchers.length} 張傳票（尚未寫入）` : '此區間沒有待開立的帳款');
      $('vmBody').innerHTML = r.vouchers.map((v) => voucherCard(v, false)).join('') + skippedHtml(r.skipped);
    } catch (e) { vNote(e.message, true); }
  }

  async function createVouchers() {
    try {
      const { from, to } = vRange();
      if (!confirm(`確定開立 ${from} ～ ${to} 的傳票？`)) return;
      const r = await api('/api/vouchers', { action: 'create', from, to });
      vNote(r.created.length ? `已開立 ${r.created.length} 張傳票：${r.created.map((v) => v.voucher_no).join('、')}` : '此區間沒有待開立的帳款（已開過的不會重開）');
      $('vmBody').innerHTML = r.created.map((v) => voucherCard(v, true)).join('') + skippedHtml(r.skipped);
    } catch (e) { vNote(e.message, true); }
  }

  async function listVouchers() {
    try {
      const { from, to } = vRange();
      const rows = await api(`/api/vouchers?from=${from}&to=${to}`);
      vNote(`已開傳票 共 ${rows.length} 張`);
      $('vmBody').innerHTML = rows.length ? `<table class="list"><thead><tr>
          <th>傳票號碼</th><th>傳票日期</th><th>傳票種類</th><th>摘要</th><th class="r">借方合計</th><th class="r">貸方合計</th><th>帳款筆數</th><th>狀態</th><th>內容</th>
        </tr></thead><tbody>${rows.map((v) => `<tr>
          <td><b>${esc(v.voucher_no)}</b></td><td>${rocCompact(v.vdate)}</td><td><span class="vkind ${esc(v.vtype)}">${esc(v.vkind)}</span></td>
          <td>${esc(v.summary)}</td><td class="r">${fmt(v.total_dr)}</td><td class="r">${fmt(v.total_cr)}</td>
          <td class="center">${esc(v.doc_count)}</td><td>${esc(v.status)}</td>
          <td><button type="button" data-vno="${esc(v.voucher_no)}">內容</button></td></tr>`).join('')}</tbody></table>` : '';
    } catch (e) { vNote(e.message, true); }
  }

  const PAY_COND = { 1: '現金', 2: '開票', 3: '匯款', 4: '信用卡', 5: '電子支付' };
  async function listBank() {
    try {
      const { from, to } = vRange();
      const r = await api(`/api/vouchers?bank=1&from=${from}&to=${to}`);
      vNote(`銀行存款明細 ${from} ～ ${to}　共 ${r.rows.length} 筆`);
      $('vmBody').innerHTML = `<table class="list"><thead><tr>
          <th>日期</th><th>帳戶</th><th>摘要</th><th>收費單號</th><th>付款方式</th><th class="r">存入</th><th class="r">提出</th><th class="r">餘額</th><th>傳票號碼</th>
        </tr></thead><tbody>
        <tr class="total"><td colspan="7" class="r">期初餘額</td><td class="r">${fmt(r.opening)}</td><td></td></tr>
        ${r.rows.map((t) => `<tr>
          <td>${rocCompact(t.txn_date)}</td><td>${esc(t.bank_name)}</td><td>${esc(t.summary)}</td><td>${esc(t.ref_no)}</td>
          <td>${esc(PAY_COND[String(t.pay_cond).trim()] || '')}</td>
          <td class="r">${t.dc === 'D' ? fmt(t.amount) : ''}</td><td class="r">${t.dc === 'C' ? fmt(t.amount) : ''}</td>
          <td class="r">${fmt(t.balance)}</td>
          <td>${t.voucher_no ? `<button type="button" data-vno="${esc(t.voucher_no)}">${esc(t.voucher_no)}</button>` : ''}</td></tr>`).join('')}
        <tr class="total"><td colspan="7" class="r">期末餘額</td><td class="r">${fmt(r.closing)}</td><td></td></tr>
        </tbody></table>`;
    } catch (e) { vNote(e.message, true); }
  }

  const SRC = { 'car-online': '汽車險網投', 'travel-online': '旅遊險網投', 'fire-pay': '住火繳費', bank: '銀行匯入' };
  async function listSuspense() {
    try {
      const { from, to } = vRange();
      const rows = await api(`/api/vouchers?suspense=1&from=${from}&to=${to}`);
      const open = rows.filter((r) => r.status !== '已沖銷');
      vNote(`暫收保費 ${from} ～ ${to}　共 ${rows.length} 筆${open.length ? `，未沖銷 ${open.length} 筆` : ''}`, open.length > 0);
      $('vmBody').innerHTML = rows.length ? `<table class="list"><thead><tr>
          <th>收費單號</th><th>入帳日</th><th>來源</th><th>單號</th><th>付款人</th><th>付款方式</th><th class="r">金額</th><th>狀態</th><th>銀存傳票</th>
        </tr></thead><tbody>${rows.map((r) => `<tr>
          <td><b>${esc(r.rcv_no)}</b></td><td>${rocCompact(r.rcv_date)}</td><td>${esc(SRC[r.source] || r.source)}</td><td>${esc(r.ref_no)}</td>
          <td>${esc(r.payer)}</td><td>${esc(PAY_COND[String(r.pay_cond).trim()] || '')}</td><td class="r">${fmt(r.amount)}</td>
          <td><span class="tag s2">${esc(r.status)}</span></td>
          <td>${r.voucher_no ? `<button type="button" data-vno="${esc(r.voucher_no)}">${esc(r.voucher_no)}</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '';
    } catch (e) { vNote(e.message, true); }
  }

  const KIND_NAME = { 5111: '強制險', 5112: '任意險' };
  const STL_STA = { N: '未審', F: '審過', S: '彙計', P: '支付', C: '理賠退件' };
  async function listClaims() {
    try {
      const { from, to } = vRange();
      const rows = await api(`/api/vouchers?claims=1&from=${from}&to=${to}`);
      vNote(`理賠帳款檔（賠案日 ${from} ～ ${to}）共 ${rows.length} 件`);
      $('vmBody').innerHTML = rows.length ? `<table class="list"><thead><tr>
          <th>賠款號碼</th><th>賠案日</th><th>受理號碼</th><th>保單號碼</th><th>險類明細</th><th class="r">賠款金額</th><th>賠案狀態</th><th>說明</th><th>立帳傳票</th>
        </tr></thead><tbody>${rows.map((r) => `<tr>
          <td><b>${esc(r.iclose)}</b></td><td>${rocCompact(r.dclose)}</td><td>${esc(r.iclaim)}</td><td>${esc(r.ipolicy1)}</td>
          <td>${(r.details || []).map((d) => `${esc(KIND_NAME[String(d.insure_kind).trim()] || d.insure_kind)} ${fmt(d.mstl_nt)}`).join('<br>')}</td>
          <td class="r">${fmt(r.mstl_sum_nt)}</td><td>${esc(STL_STA[String(r.fstl_sta).trim()] || r.fstl_sta)}</td><td>${esc(r.cprocess)}</td>
          <td>${String(r.iacc || '').trim() ? `<button type="button" data-vno="${esc(String(r.iacc).trim())}">${esc(String(r.iacc).trim())}</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '';
    } catch (e) { vNote(e.message, true); }
  }

  async function openVoucherDetail(no) {
    const v = await api('/api/vouchers?no=' + encodeURIComponent(no));
    v.lines = v.lines.map((l) => ({ ...l, dr: Number(l.dr), cr: Number(l.cr) }));
    $('vdTitle').textContent = `傳票內容　${v.voucher_no}`;
    $('vdBody').innerHTML = voucherCard(v, false);
    $('voucherDetail').classList.remove('hidden');
  }

  init().catch((e) => msg('初始化失敗：' + e.message, false));
})();
