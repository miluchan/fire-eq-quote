/* 保單批改／退保／註銷 */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (n) => (n === null || n === undefined || n === '' ? '' : Number(n).toLocaleString('zh-TW'));
  const roc = (iso) => { if (!iso) return ''; const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${String(Number(y) - 1911).padStart(3, '0')}${m}${d}`; };
  const rocShow = (iso) => { const r = roc(iso); return r.length === 7 ? `${r.slice(0, 3)}/${r.slice(3, 5)}/${r.slice(5)}` : r; };
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const ETYPE = { P: '保單', E: '批改加減費', N: '批註', 1: '退保', 5: '註銷' };
  const RCV = { N: '未收費', P: '已收費', X: '註銷沖銷', F: '待退費', S: '收費中' };
  const RCVTAG = { N: 'warn', P: 'ok', X: '', F: 'bad', S: 'warn' };
  const REASON = { REQUEST: '要保人申請', TRANSFER: '過戶', SCRAP: '報廢／繳銷牌照／失竊', INSURER: '保險公司終止', DUP: '重複投保', VOID: '自始無效' };
  const METHOD = { MANUAL: '手輸', PRORATA: '日割', SHORT: '短期費率', FULL: '全額', NONE: '—' };
  const PAYSTATE = { paid: ['已收費', 'ok'], unpaid: ['未收費', 'warn'], mixed: ['部分未收費', 'warn'] };
  const COMM = { N: '未收費', R: '已收費', S: '已彙計', P: '已支付' };

  const toast = (msg, err) => {
    const t = $('toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hidden'), err ? 6000 : 3000);
  };
  async function api(url, body) {
    const r = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) { location.href = '/login?next=/endorse'; throw new Error('請重新登入'); }
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }
  async function busy(btn, fn) { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; } }

  // ── 查詢 ──
  $('btnSearch').onclick = (e) => busy(e.target, async () => {
    const kw = $('kw').value.trim();
    if (/^[A-Za-z]{2}\d{11}$/.test(kw)) return loadPolicy(kw.toUpperCase());
    const rows = await api(`/api/endorse?search=${encodeURIComponent(kw)}`);
    $('list').innerHTML = rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>保單號碼</th><th>被保險人</th><th>出單日</th><th>保險期間</th><th>經辦人</th><th class="n">淨保費</th><th>狀態</th></tr></thead><tbody>
      ${rows.map((r) => `<tr class="click" data-p="${esc(r.ipolicy1)}"><td class="mono">${esc(r.ipolicy1)}</td><td>${esc(r.nassured)}</td><td>${rocShow(r.dplyend)}</td>
        <td>${rocShow(r.dbegin)}～${rocShow(r.dend)}</td><td class="mono">${esc(r.iofficer)}</td><td class="n money">${num(r.net_prem)}</td>
        <td>${r.term ? `<span class="tag bad">已${ETYPE[r.term]}</span>` : '<span class="tag ok">有效</span>'}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">查無保單</div>';
  });
  $('kw').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) $('btnSearch').click(); });
  $('list').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-p]'); if (tr) loadPolicy(tr.dataset.p).catch((er) => toast(er.message, true)); });

  // ── 保單內容 ──
  let P = null;
  async function loadPolicy(no) {
    P = await api(`/api/endorse?policy=${encodeURIComponent(no)}`);
    $('list').innerHTML = '';
    $('policy').classList.remove('hidden');
    const [ps, pt] = PAYSTATE[P.pay_state] || ['', ''];
    $('summary').innerHTML = `<div class="kv">
      <div><span>保單號碼</span><b class="mono">${esc(P.ipolicy1)}</b></div><div><span>被保險人</span>${esc(P.nassured)}</div>
      <div><span>保險期間</span>${rocShow(P.dbegin)}～${rocShow(P.dend)}</div><div><span>經辦人／經紀人</span>${esc(P.iofficer)}${P.ibroker ? `／${esc(P.ibroker)}` : ''}</div>
      <div><span>淨保費</span><b class="money">${num(P.net_prem)}</b></div><div><span>收費狀態</span><span class="tag ${pt}">${ps}</span>${P.unpaid_amt ? ` 未收 ${num(P.unpaid_amt)}` : ''}</div>
      <div><span>理賠結案</span>${P.claims} 件</div><div><span>保單狀態</span>${P.terminated ? `<span class="tag bad">已${ETYPE[P.terminated]}</span>` : '<span class="tag ok">有效</span>'}</div>
      <div style="grid-column:1/-1"><span>通訊地址</span>${esc(P.aassured)}</div></div>`;
    const comm = Object.fromEntries(P.commissions.map((c) => [c.ledger_id, c]));
    $('rows').innerHTML = `<table class="t"><thead><tr><th>批單號碼</th><th>類別</th><th>出單日</th><th class="n">保費</th><th>收支</th><th>收費／退撥單號</th><th>立帳傳票</th><th class="n">佣金</th><th>說明</th><th></th></tr></thead><tbody>
      ${P.rows.map((r) => { const c = comm[r.id]; return `<tr><td class="mono">${esc(r.iendorse || '（原保單）')}</td><td>${ETYPE[r.ftype] || r.ftype}</td><td>${rocShow(r.dplyend)}</td>
        <td class="n money">${num(r.mprem_nt)}</td><td><span class="tag ${RCVTAG[r.frcvpay] || ''}">${RCV[r.frcvpay] || r.frcvpay}</span></td>
        <td class="mono">${esc(r.ipay)}${r.dpay ? `<br><small>${rocShow(r.dpay)}</small>` : ''}</td><td class="mono">${esc(r.iacc)}</td>
        <td class="n">${c ? `${num(c.mcommit_nt)}<br><small>${COMM[c.fstatus] || c.fstatus}</small>` : ''}</td><td><small>${esc(r.eprocess)}</small></td>
        <td>${r.ftype !== 'P' && r.frcvpay === 'N' && r.mprem_nt > 0 ? `<button class="small primary payBtn" data-id="${r.id}">繳費</button>` : ''}</td></tr>`; }).join('')}
      </tbody></table><p class="hint">待退費（退保審過）的批單由財會系統「退費」付款；註銷沖銷表示保單未收費，應收與批單互相沖銷。</p>`;
    $('ends').innerHTML = P.endorsements.length ? `<div class="wrap"><table class="t"><thead><tr><th>批單號碼</th><th>種類</th><th>原因</th><th>生效日</th><th class="n">批改前保費</th><th class="n">加費／退費</th><th>計算</th><th>說明</th><th>經辦</th></tr></thead><tbody>
      ${P.endorsements.map((e) => `<tr><td class="mono">${esc(e.iendorse)}</td><td>${ETYPE[e.etype]}</td><td>${esc(REASON[e.reason] || '')}</td><td>${rocShow(e.eff_date)}</td>
        <td class="n">${num(e.prem_before)}</td><td class="n money">${e.delta ? num(e.delta) : ''}</td><td>${METHOD[e.method] || ''}<br><small>${esc(e.calc_note)}</small></td>
        <td><small>${esc(e.memo)}${e.changes ? Object.entries(e.changes).map(([k, v]) => `<br>${esc(k)}：${esc(v.from)} → ${esc(v.to)}`).join('') : ''}</small></td><td>${esc(e.created_by)}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">尚無批改紀錄</div>';
    $('act').classList.toggle('hidden', Boolean(P.terminated));
    $('actTitle').textContent = P.terminated ? `批改作業（保單已${ETYPE[P.terminated]}，不能再批改）` : '批改作業';
    $('effDate').value = roc(today < P.dbegin ? P.dbegin : today > P.dend ? P.dend : today);
    $('delta').value = ''; $('memo').value = '';
    $('cName').value = P.nassured; $('cAddr').value = P.aassured; $('cAddrA').value = P.aassured_a;
    clearResult(); syncType();
    $('policy').scrollIntoView({ behavior: 'smooth' });
  }
  $('rows').addEventListener('click', (e) => {
    if (!e.target.classList.contains('payBtn')) return;
    const c = prompt('批加保費繳費（虛擬）\n付款方式：1 現金、2 開票、3 匯款', '3');
    if (!c) return;
    busy(e.target, async () => {
      const r = await api('/api/endorse', { action: 'pay', ledgerId: Number(e.target.dataset.id), payCond: c.trim() });
      toast(`已繳費，收費單號 ${r.receiptNo}`); await loadPolicy(P.ipolicy1);
    });
  });

  // ── 批改作業 ──
  const etype = () => document.querySelector('input[name=etype]:checked').value;
  const RULES = {
    E: '批改加減費：加費待收費（可在上表按「繳費」）；減費需保單已收費，產生待退費批單由財會退費。佣金依原保單佣金率同步加減。',
    N: '批註：只變更資料，不影響保費、不產生帳款。',
    1: '退保：報廢／繳銷牌照／失竊、保險公司終止按日數比例；要保人申請（含過戶）經過 30 天內按日數比例、超過依短期費率表；強制險扣除固定費用後按日數比例；旅平險生效後不退費。需保單已收費。佣金依退費比例追回。',
    5: '註銷：自始無效（重複投保等），全額退費、佣金全額追回；保單未收費則應收沖銷不退費。有理賠結案的保單不能註銷。',
  };
  function syncType() {
    const t = etype();
    for (const k of ['E', 'N', '1', '5']) document.querySelectorAll(`.f-${k}`).forEach((x) => { if (!x.className.split(' ').some((c) => c === `f-${t}`)) x.classList.add('hidden'); });
    document.querySelectorAll(`.f-${t}`).forEach((x) => x.classList.remove('hidden'));
    $('rule').textContent = RULES[t];
    clearResult();
  }
  document.querySelectorAll('input[name=etype]').forEach((x) => x.addEventListener('change', syncType));
  ['effDate', 'delta', 'reason1', 'reason5', 'cName', 'cAddr', 'cAddrA'].forEach((id) => $(id).addEventListener('input', clearResult));
  function clearResult() { $('result').innerHTML = ''; $('btnCreate').disabled = true; }
  function payload() {
    const t = etype();
    return { ipolicy1: P.ipolicy1, etype: t, reason: t === '1' ? $('reason1').value : t === '5' ? $('reason5').value : '',
      effDate: ['E', '1'].includes(t) ? $('effDate').value.trim() : '', delta: t === 'E' ? Number(String($('delta').value).replace(/,/g, '')) : 0,
      changes: t === 'N' ? { nassured: $('cName').value, aassured: $('cAddr').value, aassured_a: $('cAddrA').value } : null, memo: $('memo').value };
  }
  $('btnQuote').onclick = (e) => busy(e.target, async () => {
    const q = await api('/api/endorse', { action: 'quote', ...payload() });
    const settle = { N: '加費待收費', F: '待財會退費', X: '保單未收費：應收沖銷，不退費', '': q.delta ? '' : '不產生帳款' }[q.settle];
    $('result').innerHTML = `<div class="result">
      <div>${esc(ETYPE[q.etype])}${q.reason ? `（${esc(REASON[q.reason])}）` : ''}　生效日 ${rocShow(q.effDate)}　計算：${METHOD[q.method] || ''}</div>
      <div>${esc(q.note)}</div>
      ${q.etype === 'N' ? '' : `<div>批改前保費 ${num(q.prem_before)} → 批改後 ${num(q.prem_after)}　${q.delta >= 0 ? '加費' : '退費'} <b class="money">${num(Math.abs(q.delta))}</b>　${esc(settle || '')}</div>`}
    </div>`;
    $('btnCreate').disabled = false;
  });
  $('btnCreate').onclick = (e) => busy(e.target, async () => {
    const x = payload();
    if (!confirm(`確定${ETYPE[x.etype]}保單 ${x.ipolicy1}？${['1', '5'].includes(x.etype) ? '\n退保／註銷後不能再批改。' : ''}`)) return;
    const r = await api('/api/endorse', { action: 'create', ...x });
    toast(`已建立批單 ${r.iendorse}`);
    await loadPolicy(P.ipolicy1);
  });

  // ── 登入 ──
  (async () => {
    try {
      const me = await api('/api/auth?me=1');
      if (me.type !== 'E') { document.querySelector('main').innerHTML = '<div class="empty err">保單批改限公司業代使用</div>'; }
      $('who').textContent = `${me.code} ${me.typeName || ''}`;
    } catch (e) { toast(e.message, true); }
    $('btnMenu').onclick = () => { location.href = '/menu'; };
    const q = new URLSearchParams(location.search).get('policy');
    if (q) loadPolicy(q).catch((e) => toast(e.message, true));
  })();
})();
