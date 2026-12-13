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
    if (P.judge && P.user) return judgeRun({ choice, action, at: hhmm() });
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

  // ── 심사용 계정: 모의 실행 (서버에 보내지 않음, 저장하지 않음 → 새로고침하면 처음 상태) ──
  function judgeRun(st) {
    const box = $('decide-box');
    const what = st.choice === 'reject' ? '거절' : `${P.actKo[st.action]} ${st.choice === 'alt' ? '다른 조치 ' : ''}승인`;
    box.innerHTML = '';
    const mk = document.createElement('div'); mk.className = 'mk'; mk.textContent = '결정 (모의 실행)';
    const h = document.createElement('div'); h.className = 'h3'; h.textContent = `${st.at} ${P.user} (심사용) ${what}`;
    const s = document.createElement('p'); s.className = 's'; s.setAttribute('role', 'status');
    s.textContent = st.choice === 'reject' ? '거절됨 · 조치 실행 없음. 담당자가 직접 조사' : '모의 실행 중… (실제 서버 조작 없음)';
    box.append(mk, h, s);
    const tl = $('timeline');
    const addTl = (text, strong) => { if (!tl) return; const li = document.createElement('li'), t = document.createElement('span'), x = document.createElement(strong ? 'b' : 'span'); t.className = 't mute'; t.textContent = st.at; x.textContent = text; const w = document.createElement('span'); w.append(x); li.append(t, w); tl.append(li); };
    addTl(`${P.user} (심사용) ${what} · 웹`, true);
    const again = () => { const p = document.createElement('p'); p.className = 's'; const b = document.createElement('button'); b.className = 'link'; b.textContent = '처음 상태로 다시 해 보기'; b.addEventListener('click', () => location.reload()); p.append(b); box.append(p); };
    if (st.choice === 'reject') return again();
    setTimeout(() => {
      const rec = document.querySelector(`[data-rec="${st.action}"]`);
      if (P.simulated && P.sims && P.sims[st.action]) {
        show('[data-before]', false); show('[data-rec]', false);
        const def = $('rec-default'); if (def) def.hidden = true;
        const r = $('result-box'); if (r) r.hidden = true;
        if (rec) rec.hidden = false;
        s.textContent = P.sims[st.action].text;
        addTl(P.sims[st.action].text);
      } else if (P.recorded && st.action === (P.recordedAction || P.type)) {
        show('[data-after]', true); show('[data-before]', false);
        s.textContent = '실제 환경에서 같은 조치를 실행한 기록으로 결과와 회복 그래프를 보여 줌';
      } else {
        s.textContent = `이 장애는 실제 환경 기록이라 ${P.actKo[P.recordedAction || P.type]} 결과만 있음. 다른 조치는 선택만 기록`;
      }
      again();
    }, 1500);
  }

  // ── 데모 재생 ──
  function show(sel, on) { document.querySelectorAll(sel).forEach((el) => { el.hidden = !on; }); }
  function replay(st) {
    const box = $('decide-box');
    const who = st.replayOnly ? '기록 재생 ·' : `${st.at} 데모 사용자`;
    const what = st.choice === 'reject' ? '거절' : `${P.actKo[st.action]} ${st.choice === 'alt' ? '다른 조치 ' : ''}승인`;
    box.innerHTML = '';
    const mk = document.createElement('div'); mk.className = 'mk'; mk.textContent = '결정 (데모)';
    const h = document.createElement('div'); h.className = 'h3'; h.textContent = `${who} ${what} (${st.replayOnly ? '기록' : '웹'})`;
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
  const rp = document.querySelector('[data-replay]');
  if (rp) rp.addEventListener('click', () => replay({ choice: 'approve', action: P.recordedAction || P.type, at: hhmm(), replayOnly: true }));
  const saved = localStorage.getItem(KEY);
  if (saved && !P.real && !P.judge) { try { replay(JSON.parse(saved)); } catch {} }
  const reset = document.querySelector('[data-reset]');
  if (reset) reset.addEventListener('click', () => { localStorage.removeItem(KEY); location.reload(); });
})();
