// 장애 상세 페이지 버튼: 승인 · 다른 조치 · 거절 → 확인 창 → (로그인) 서버에 결정 요청 / (데모) 기록 재생
// 데모 재생은 서버 상태를 바꾸지 않고 이 브라우저(localStorage)에만 남는다.
(function () {
  const dataEl = document.getElementById('page-data');
  if (!dataEl) return;
  const P = JSON.parse(dataEl.textContent);
  const $ = (id) => document.getElementById(id);
  const dlg = $('confirm');
  const KEY = 'demo:' + P.id;
  const hhmm = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 16);
  let choice = null;

  function openConfirm(ch) {
    choice = ch;
    const altWrap = $('cf-alt-wrap');
    altWrap.hidden = ch !== 'alt';
    $('cf-title').textContent = ch === 'reject' ? '거절 확인' : '실행 확인';
    $('cf-body').textContent = ch === 'approve' ? `${P.label} 실행. 되돌릴 수 있는 조치` : ch === 'alt' ? `AI 추천(${P.label}) 대신 다른 조치를 실행` : `AI 추천(${P.label})을 거절. 조치 없이 담당자가 직접 조사`;
    $('cf-ok').textContent = ch === 'reject' ? '거절' : '실행';
    fillCheck();
    if (dlg.showModal) dlg.showModal(); else if (confirm($('cf-body').textContent)) done('ok');
  }
  // 확인 창: 영향·근거·위험·권한 요약 + 이 선택으로 실행될 명령
  function fillCheck() {
    const box = $('cf-check');
    if (!box || !P.check) return;
    const act = choice === 'approve' ? P.type : choice === 'alt' ? $('cf-alt').value : null;
    const rows = [['영향', P.check.impact], ['근거', P.check.cause], ['위험', act && P.risks && P.risks[act] ? P.risks[act] : P.check.risk], ['권한', P.check.auth], ['실행 명령', act ? (P.commands && P.commands[act]) || '-' : '없음 (거절)']];
    box.innerHTML = '';
    rows.forEach(([k, v]) => {
      const d = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = k;
      if (k === '실행 명령' && act) { const c = document.createElement('code'); c.textContent = v; dd.append(c); } else dd.textContent = v;
      d.append(dt, dd); box.append(d);
    });
  }
  if ($('cf-alt')) $('cf-alt').addEventListener('change', fillCheck);
  function done(rv) {
    if (rv !== 'ok') return;
    const action = choice === 'approve' ? P.type : choice === 'alt' ? $('cf-alt').value : 'none';
    if (P.real) return sendReal(choice, action);
    const st = { choice, action, at: hhmm() };
    localStorage.setItem(KEY, JSON.stringify(st));
    replay(st);
  }
  if (dlg) dlg.addEventListener('close', () => done(dlg.returnValue));
  document.querySelectorAll('[data-choice]').forEach((b) => b.addEventListener('click', () => openConfirm(b.dataset.choice)));

  // ── 실제 결정 (로그인) ──
  async function sendReal(ch, action) {
    const box = $('decide-box');
    box.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      const r = await fetch(`/api/incidents/${encodeURIComponent(P.id)}/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ choice: ch, action, step: P.step }) });
      const j = await r.json();
      if (!r.ok) { note(j.error || '처리 실패'); box.querySelectorAll('button').forEach((b) => { b.disabled = false; }); return; }
      location.reload();
    } catch (e) { note('서버 연결 실패: ' + e.message); }
  }
  function note(text) {
    let p = document.getElementById('decide-note');
    if (!p) { p = document.createElement('p'); p.id = 'decide-note'; p.className = 'warn'; p.setAttribute('role', 'alert'); $('decide-box').appendChild(p); }
    p.textContent = text;
  }
  // 조치 실행·회복 확인 중이면 10초마다 새로 고침
  if (P.phase === 'executing' || P.phase === 'verifying') setTimeout(() => location.reload(), 10000);

  // ── 데모 재생 ──
  function show(sel, on) { document.querySelectorAll(sel).forEach((el) => { el.hidden = !on; }); }
  function replay(st) {
    const box = $('decide-box');
    const who = `${st.at} 데모 사용자`;
    const what = st.choice === 'reject' ? '거절' : `${P.actKo[st.action]} ${st.choice === 'alt' ? '다른 조치 ' : ''}승인`;
    box.innerHTML = '';
    const mk = document.createElement('div'); mk.className = 'mk'; mk.textContent = '결정 (데모)';
    const h = document.createElement('div'); h.className = 'h3'; h.textContent = `${who} ${what} (웹)`;
    box.append(mk, h);
    const sameAsRecord = st.choice !== 'reject' && (P.recordedAction ? st.action === P.recordedAction : st.action === P.type);
    if (st.choice === 'reject') {
      const s = document.createElement('p'); s.className = 's'; s.textContent = '거절됨 · 조치 실행 없음. 담당자가 직접 조사'; box.append(s);
      return;
    }
    if (P.simulated && P.sims && P.sims[st.action]) {
      show('[data-after]', st.action === P.type); show('[data-before]', st.action !== P.type);
      const s = document.createElement('p'); s.className = 's'; s.textContent = P.sims[st.action].text; box.append(s);
      if (st.action !== P.type) { const r = $('result-box'); if (r) r.hidden = true; }
      return;
    }
    if (P.recorded && sameAsRecord) { show('[data-after]', true); show('[data-before]', false); return; }
    const s = document.createElement('p'); s.className = 's';
    s.textContent = P.recorded ? '이 조치는 실제 환경 기록이 없어 결과를 재생할 수 없음. 선택만 이 브라우저에 남김' : '데모 모드라 실제 조치 없음. 온콜 로그인 후에만 실행';
    box.append(s);
  }
  const saved = localStorage.getItem(KEY);
  if (saved && !P.real) { try { replay(JSON.parse(saved)); } catch {} }
  const reset = document.querySelector('[data-reset]');
  if (reset) reset.addEventListener('click', () => { localStorage.removeItem(KEY); location.reload(); });
})();
