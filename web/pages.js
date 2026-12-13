// 웹 화면 HTML (서버에서 그림): 장애 목록 · 장애 상세 · 검증 결과 · 온콜 로그인
// 버튼 동작(확인 창, 데모 재생, 실제 승인 요청)은 web/site.js
const Core = require('../core.js');
const A = Core.ACTION_KO, S = Core.short;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ACT = { rollback: '롤백', restart: '재시작', scaleout: '스케일아웃' };

function layout({ title, tab, body, user, authEnabled, judge, next = '/' }) {
  const t = (k, href, label) => `<a href="${href}"${tab === k ? ' aria-current="page"' : ''}>${label}</a>`;
  const login = user
    ? `<form method="post" action="/logout" class="who"><span>${esc(user.name)} · ${judge ? '심사용' : '온콜'}</span><button type="submit" class="ghost">로그아웃</button></form>`
    : `<a class="ghost" href="/login?next=${encodeURIComponent(next)}">${judge ? '심사용 로그인' : '온콜 로그인'}</a>`;
  return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · 온콜 도우미</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@400;500;700;800&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/web/site.css"></head>
<body><header class="top"><a class="brand" href="/">온콜 도우미</a>
<nav class="pills" aria-label="화면">${t('list', '/', '장애 목록')}${t('verify', '/verify', '검증 결과')}</nav>${authEnabled || user ? login : '<span></span>'}</header>
<main class="wrap">${body}</main>
<script src="/web/site.js" defer></script></body></html>`;
}

const badge = (verdict) => `<span class="badge v-${esc((verdict || '').slice(0, 2))}">${esc(verdict)}</span>`;
const stBadge = (text, tone) => `<span class="badge s-${tone}">${esc(text)}</span>`;
const when = (ms) => { const d = new Date(ms + 9 * 3600e3); return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.toISOString().slice(11, 16)}`; };

// ── 장애 목록 ──
function listPage({ data, filter, user, authEnabled, judge }) {
  const { rows, cards, counts } = data;
  const f = (k, label) => `<a class="chip${filter === k ? ' on' : ''}" href="/?f=${k}"${filter === k ? ' aria-current="true"' : ''}>${label}</a>`;
  const body = `
<div class="head"><h1>장애 목록</h1><p class="sub">Slack 알림의 '자세히 보기'에서 해당 장애로 바로 연결됨</p></div>
<div class="grid3">
  <div class="card c-blue"><div class="k">지금 처리 중</div><div class="big">${cards.active}건</div><div class="s">${cards.active ? '승인 대기·조치 중인 장애' : '승인 대기 중인 장애 없음'}</div></div>
  <div class="card c-mint"><div class="k">회복 완료</div><div class="big">${cards.recovered}건</div><div class="s">실제 환경에서 조치 후 회복 확인</div></div>
  <div class="card c-cream"><div class="k">평균 회복 시간</div><div class="big">${cards.avgMin != null ? `${cards.avgMin}분` : '-'}</div><div class="s">장애 시작부터 회복 확인까지</div></div>
</div>
<div class="chips" role="group" aria-label="데이터 고르기">${f('live', `실제 환경 ${counts.live}건`)}${f('rcaeval', `실험 데이터 ${counts.rcaeval}건`)}${f('scenario', `직접 만든 시나리오 ${counts.scenario}건`)}</div>
${filter !== 'live' ? '<p class="note">실험 데이터·시나리오는 녹화된 AI 원인 분석 결과이고, 조치는 모의 실행(실제 서버 대신 장애 유형별 회복 가정표로 결과를 만듦)</p>' : ''}
<div class="tablebox"><table class="list"><thead><tr><th>시작</th><th>판정</th><th>무슨 일</th><th>담당</th><th>조치</th><th>상태</th></tr></thead><tbody>
${rows.map((r) => `<tr><td class="mute t" data-l="시작">${esc(when(r.startedAt))}</td><td data-l="판정">${badge(r.verdict)}</td>
<td data-l="무슨 일"><a class="rowlink" href="/incidents/${encodeURIComponent(r.id)}">${esc(r.title)}</a>${r.source !== 'live' && r.source !== 'server' ? `<div class="mute small">${esc(r.outcome)}</div>` : ''}</td>
<td data-l="담당">${esc(r.summary.team)}</td><td data-l="조치">${esc(r.listAction)}</td><td data-l="상태">${stBadge(r.statusText, r.statusTone)}</td></tr>`).join('') || '<tr><td colspan="6" class="mute">기록 없음</td></tr>'}
</tbody></table></div>
<p class="note center">'대시보드'·'무시'로 판정된 알람(담당자 호출 없음)은 실험 데이터·시나리오 탭에서 확인</p>`;
  return layout({ title: '장애 목록', tab: 'list', body, user, authEnabled, judge, next: '/' });
}

// ── 회복 그래프: 선 1개, 점선 기준선(회복 기준, 없으면 평소), 점 3개 ──
function chartSvg(c) {
  const W = 1000, H = 300, L = 10, R = 990, T = 40, B = 230;
  const t0 = Math.min(...c.points.map((p) => p[0]), ...c.marks.map((m) => m.t)), t1 = Math.max(...c.points.map((p) => p[0]), ...c.marks.map((m) => m.t));
  const vmax = Math.max(c.baseMs * 1.5, c.limitMs || 0, ...c.points.map((p) => p[1]));
  const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (R - L);
  const y = (v) => B - (v / vmax) * (B - T);
  const at = (t) => { // 선 위의 값 (점 사이는 직선으로 이음)
    const ps = c.points; if (t <= ps[0][0]) return ps[0][1]; if (t >= ps[ps.length - 1][0]) return ps[ps.length - 1][1];
    const i = ps.findIndex((p) => p[0] >= t); const [a, b] = [ps[i - 1], ps[i]]; return a[1] + ((b[1] - a[1]) * (t - a[0])) / (b[0] - a[0]);
  };
  const peak = c.points.reduce((a, p) => (p[1] > a[1] ? p : a), c.points[0]);
  const fmt = (v) => `${Math.round(v).toLocaleString('en-US')}${c.unit}`;
  const tone = { start: '#e8590c', act: '#1f5ef5', ok: '#0f8a5f' };
  // 점 아래에는 번호만, 설명은 그래프 밑 범례(HTML)로: 폰에서도 읽히게
  const label = (m) => `<text x="${Math.min(R - 16, Math.max(L + 16, x(m.t))).toFixed(1)}" y="${B + 50}" font-size="30" font-weight="700" text-anchor="middle" fill="${tone[m.tone]}">${esc(m.n)}</text>`;
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(c.label)}: 평소 ${fmt(c.baseMs)}, 최고 ${fmt(peak[1])}">
${c.limitMs != null ? `<line x1="${L}" y1="${y(c.baseMs)}" x2="${R}" y2="${y(c.baseMs)}" stroke="#c9cfd8" stroke-width="2"/>
<text x="${L + 4}" y="${y(c.baseMs) + 22}" font-size="18" fill="#9aa2ae">평소 ${fmt(c.baseMs)}</text>
<line x1="${L}" y1="${y(c.limitMs)}" x2="${R}" y2="${y(c.limitMs)}" stroke="#0f8a5f" stroke-dasharray="6 6"/>
<text x="${L + 4}" y="${y(c.limitMs) - 8}" font-size="20" fill="#0f8a5f">회복 기준 ${fmt(c.limitMs)}</text>` : `<line x1="${L}" y1="${y(c.baseMs)}" x2="${R}" y2="${y(c.baseMs)}" stroke="#8a94a6" stroke-dasharray="6 6"/>
<text x="${L + 4}" y="${y(c.baseMs) - 8}" font-size="20" fill="#5b6472">평소 ${fmt(c.baseMs)}</text>`}
${c.points.slice(1).map((p, i) => { const a = c.points[i]; return `<line x1="${x(a[0]).toFixed(1)}" y1="${y(a[1]).toFixed(1)}" x2="${x(p[0]).toFixed(1)}" y2="${y(p[1]).toFixed(1)}" stroke="#1f5ef5" stroke-width="4" stroke-linecap="round"${p[2] ? ' stroke-dasharray="4 10" opacity="0.6"' : ''}/>`; }).join('')}
${c.points.some((p) => p[2]) ? `<text x="${R - 4}" y="${T - 14}" font-size="18" text-anchor="end" fill="#5b6472">흐린 점선: 측정값 없음 (조치 전까지 장애 계속)</text>` : ''}
<text x="${Math.min(R - 120, x(peak[0]) + 8)}" y="${Math.max(22, y(peak[1]) - 10)}" font-size="20" fill="#1a1d23">${fmt(peak[1])}</text>
${c.marks.map((m) => `<circle cx="${x(m.t).toFixed(1)}" cy="${y(at(m.t)).toFixed(1)}" r="9" fill="${tone[m.tone]}" stroke="#fff" stroke-width="3"/>`).join('')}
${c.marks.map(label).join('')}
</svg>`;
}

// ── 장애 상세 ──
function detailPage({ vm, user, authEnabled, real, judge }) {
  const jUser = judge && user; // 심사용 로그인: 화면에서 직접 눌러 보는 모의 실행 (실제 서버 조작 없음)
  const jGuest = judge && !user; // 공개 데모 로그인 전: 기록 재생만
  const sm = vm.summary;
  const a = vm.action;
  const pending = a && (!a.decision || a.decision.status === '대기') && (vm.recorded || vm.phase === 'pending');
  const demo = a && !real && pending;
  const dec = a && a.decision && a.decision.status !== '대기' ? a.decision : null;
  const hhmm = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(11, 16);
  const hide = vm.recorded ? ' data-after hidden' : '';

  // 승인 전 확인: 영향·근거·위험·권한 (확인 창에도 같은 요약 + 실행될 명령)
  const check = a ? {
    impact: [vm.impact.head, ...vm.impact.lines.slice(0, 2)].join(' · '),
    cause: vm.cause ? `${vm.cause.conclusion}${vm.cause.aiFailed ? ' (AI 분석 실패, 규칙 기준이라 틀릴 수 있음)' : ''}` : 'AI 원인 분석 전',
    risk: `되돌리기 ${a.reversible} · 미회복 시 다음 조치: ${a.fallback}`,
    auth: real ? `${user.name} · 온콜 로그인 · 실제 조치 실행` : jUser ? `${user.name} · 심사용 계정 · 모의 실행 (실제 서버 조작 없음)` : user ? `${user.name} 로그인 · ${vm.source === 'server' ? '' : '기록·실험 사례라 '}데모 모드 (실제 조치 없음)` : `로그인 안 함 · 데모 모드 (실제 조치 없음)${authEnabled && vm.source === 'server' ? ' · 실제 조치는 온콜 로그인 후' : ''}`,
  } : null;
  const cmdOf = (t) => (vm.simulated ? '모의 실행 (실제 명령 없음)' : (a.commands && a.commands[t]) || (vm.recorded ? '기록된 명령 없음 (재생만)' : '-'));
  const actionBox = !a ? `<section class="sec c-blue"><div class="k blue">조치</div><div class="h2">${vm.verdict === '즉시 호출' ? 'AI 원인 분석이 끝나면 추천 조치가 여기에 표시됨' : '담당자 호출 없음 · 조치 승인 대상 아님'}</div></section>` : `
<section class="sec c-blue" id="action" data-step="${a.step}" data-recorded-action="${esc(a.type)}">
  <div class="row between"><div class="k blue">조치${a.step ? ` · ${a.step + 1}번째 제안` : ''}</div>
  ${real ? '<span class="pill real">온콜 로그인 · 실제 조치 실행</span>' : jUser ? '<span class="pill real">심사용 계정 · 모의 실행 (실제 서버 조작 없음)</span>' : '<span class="pill">데모 모드 · 실제 조치 없이 기록만 재생</span>'}</div>
  <div class="h2">${esc(a.label)}</div>
  ${a.effect ? `<p class="s">기대 효과: ${esc(a.effect)}</p>` : ''}
  <div class="panel check" id="check-box"><div class="mk">승인 전 확인</div>
    <dl class="checks">
      <div><dt>영향</dt><dd>${esc(check.impact)}</dd></div>
      <div><dt>근거</dt><dd>${esc(check.cause)}</dd></div>
      <div><dt>위험</dt><dd>${esc(check.risk)}</dd></div>
      <div><dt>권한</dt><dd>${esc(check.auth)}</dd></div>
      <div><dt>실행 명령</dt><dd><code>${esc(cmdOf(a.type))}</code></dd></div>
    </dl></div>
  <div class="grid2">
    <div class="panel" id="decide-box">
      <div class="mk">${pending ? '승인 대기' : '결정'}</div>
      ${pending && jGuest ? `<div class="btns"><button class="primary" data-replay>기록 재생 보기</button><a class="ghost" href="/login?next=${encodeURIComponent(`/incidents/${vm.id}`)}">심사용 로그인</a></div>
        <p class="s">심사용 로그인 후 승인 · 다른 조치 · 거절을 직접 눌러 볼 수 있음 (모의 실행, 실제 서버 조작 없음)</p>`
      : pending ? `<div class="btns">
        <button class="primary" data-choice="approve" data-action="${esc(a.type)}">${esc(ACT[a.type] || A[a.type])} 승인</button>
        <button data-choice="alt">다른 조치</button>
        <button data-choice="reject">거절</button></div>
        <p class="s">승인 시 위 확인 내용과 실행 명령을 한 번 더 보여 줌. 여러 명이 동시에 눌러도 먼저 누른 한 명만 적용</p>
        ${!real && vm.source === 'server' ? '<p class="s">실제 조치는 온콜 로그인 후에만 실행</p>' : ''}`
        : dec ? `<div class="h3">${esc(hhmm(dec.at))} ${esc(dec.by)} ${dec.status === '거절' ? '거절' : `${esc(ACT[dec.action] || A[dec.action])} 승인`} (${esc(dec.via)})</div>` : '<div class="s">-</div>'}
    </div>
    <div class="panel" id="result-box"${pending && !vm.recorded ? ' hidden' : ''}${vm.recorded ? ' data-after hidden' : ''}>
      <div class="mk">${vm.recorded ? '승인 완료 (기록 재생)' : '실행 결과'}</div>
      ${vm.recorded && a.recorded ? `<div class="h3">${a.recorded.decisions.map((d) => `${esc(hhmm(d.at))} 온콜 ${esc(A[d.action])} 승인 (기록)`).join('<br>')}</div>` : ''}
      <div class="s" id="result-text">${(vm.recorded ? (a.recorded ? a.recorded.actions.map((x) => esc(x.text)).join('<br>') : '') : (a.actions || []).map((x) => esc(x.text)).join('<br>')) || (vm.simulated && a.sims ? esc(a.sims[a.type].text) : '')}${dec && !vm.recorded ? `<br>Slack에는 상태만 알림 (승인은 이 화면에서만)` : ''}</div>
    </div>
  </div>
</section>`;

  const rec = vm.recovery;
  const recBox = `<section class="sec c-mint" id="rec-default"${rec ? hide : ''}>
  <div class="k green">회복 확인</div>
  ${rec ? `<div class="h2">${esc(rec.head)}</div>
  ${rec.chart ? `<figure class="fig">${chartSvg(rec.chart)}<figcaption><span class="legend">${rec.chart.marks.map((m) => `<span class="lg-${m.tone}">${esc(m.n)} ${esc(m.text)}</span>`).join('')}</span>${esc(rec.rule)}</figcaption></figure>` : `<p class="s">${esc(rec.rule)}</p>`}`
    : `<div class="h2">${vm.phase === 'executing' || vm.phase === 'verifying' ? '조치 실행 후 3분간 회복 여부 확인 중' : '조치 실행 후 표시'}</div>`}
</section>${rec && vm.recorded ? `<section class="sec c-mint" data-before><div class="k green">회복 확인</div><div class="h2">조치 승인 후 표시</div><p class="s">${jUser ? '위에서 승인 · 다른 조치 · 거절을 누르면 모의 실행 후 회복 그래프를 보여 줌' : jGuest ? "데모: '기록 재생 보기'를 누르면 기록된 실행과 회복 그래프를 재생" : '데모: 위 승인 버튼을 누르면 기록된 실행과 회복 그래프를 재생'}</p></section>` : ''}${jUser && vm.recoveries ? Object.entries(vm.recoveries).map(([k, r]) => `<section class="sec c-mint" data-rec="${esc(k)}" hidden><div class="k green">회복 확인 (모의 실행)</div><div class="h2">${esc(r.head)}</div>${r.chart ? `<figure class="fig">${chartSvg(r.chart)}<figcaption><span class="legend">${r.chart.marks.map((m) => `<span class="lg-${m.tone}">${esc(m.n)} ${esc(m.text)}</span>`).join('')}</span>${esc(r.rule)}</figcaption></figure>` : `<p class="s">${esc(r.rule)}</p>`}</section>`).join('') : ''}`;

  const cause = vm.cause;
  const body = `
<nav class="crumb"><a href="/">장애 목록</a> › ${esc(vm.title)}</nav>
<section class="banner">
  <div class="row wrapgap">${badge(vm.verdict)}${stBadge(vm.status, vm.statusTone)}${vm.review ? '<span class="badge s-wait">함께 검토</span>' : ''}<span class="bmeta">${esc(vm.banner)}</span></div>
  <h1>${esc(vm.title)}<br><span class="thin">${esc(vm.outcome)}</span></h1>
  <div class="grid4">
    <div class="bcell"><div class="bk">담당</div><div class="bv">${esc(sm.team)}</div></div>
    <div class="bcell"><div class="bk">원인 서비스</div><div class="bv">${esc(sm.root)}</div></div>
    <div class="bcell"><div class="bk">한 조치</div><div class="bv">${esc(sm.did)}</div></div>
    <div class="bcell"><div class="bk">다음 할 일</div><div class="bv">${esc(sm.next)}</div></div>
  </div>
</section>
<div class="grid2">
  <section class="sec c-peach"><div class="k orange">사용자 영향</div><div class="h2">${esc(vm.impact.head)}</div><ul class="plain">${vm.impact.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></section>
  <section class="sec c-lav"><div class="k purple">'${esc(vm.verdict)}' 판정 근거</div><div class="h2">${esc(vm.rule.head)}</div><ul class="plain">${vm.rule.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></section>
</div>
<section class="sec c-gray">
  <div class="k blue">원인</div>
  ${cause ? `<div class="h2">${esc(cause.conclusion)}</div>${cause.summary ? `<p class="s">${esc(cause.summary)}</p>` : ''}
  ${cause.aiFailed ? `<p class="warn">AI 원인 분석 실패(${esc(cause.aiFailKind)}) · 규칙 판정만 적용. 원인은 처음 울린 서비스 기준이라 틀릴 수 있음</p>` : ''}
  <div class="grid3">${cause.cards.map((c, i) => `<div class="ev"><div class="num">${i + 1}</div><div class="h4">${esc(c.title)}</div><div class="s">${esc(c.text)}</div></div>`).join('')}</div>
  ${cause.calls.length ? `<details class="calls"><summary>AI가 확인한 자료 ${cause.calls.length}개 보기</summary>
  ${cause.calls.map((c, i) => `<details class="call"><summary>${i + 1}. ${esc(c.nameKo)}${c.input && Object.keys(c.input).length ? ` · ${esc(Object.values(c.input).join(', '))}` : ''}</summary><pre>${esc(JSON.stringify(c.output, null, 1))}</pre></details>`).join('')}</details>` : ''}`
    : `<div class="h2">${vm.verdict === '즉시 호출' ? 'AI 원인 분석 중' : 'AI 원인 분석 없음 (호출 대상 아님)'}</div>`}
</section>
${actionBox}
${recBox}
<div class="grid2">
  <section class="sec c-gray"><div class="k">${esc(vm.timelineTitle || '진행 기록')}</div><ol class="tl" id="timeline">${vm.timeline.map((e) => `<li${e.after && vm.recorded ? ' data-after hidden' : ''}><span class="t mute">${esc(e.t)}</span><span>${e.strong ? `<b>${esc(e.text)}</b>` : esc(e.text)}</span></li>`).join('')}</ol></section>
  <section class="sec c-cream"><div class="k brown">이후 할 일</div>${vm.todo.length ? `<div class="h3">${vm.todo.map(esc).join('<br>')}</div>` : '<div class="s">없음</div>'}
  <p class="s">${a ? `회복되지 않으면 ${'6분'} 뒤 다음 조치(${esc(a.fallback)}) 승인 요청이 여기에 표시됨` : ''}</p>${vm.recorded ? `<p class="s"><button class="link" data-reset>${jUser ? '처음 상태로 (새로고침과 같음)' : '데모 재생 처음으로'}</button></p>` : ''}</section>
</div>
<dialog id="confirm" aria-labelledby="cf-title"><form method="dialog" class="dlg">
  <h2 id="cf-title">실행 확인</h2><div id="cf-body"></div>
  <dl class="checks" id="cf-check"></dl>
  <label id="cf-alt-wrap" hidden>조치 고르기 <select id="cf-alt">${a ? a.allowed.filter((t) => t !== a.type).map((t) => `<option value="${t}">${esc(a.svc)} ${esc(A[t])}</option>`).join('') : ''}</select></label>
  <p class="s" id="cf-mode">${real ? '실제 조치를 실행함. 되돌릴 수 있는 조치(롤백·재시작·스케일아웃)만 가능' : jUser ? '심사용 계정 · 모의 실행만 (실제 서버 조작 없음) · 새로고침하면 처음 상태로' : '데모 모드 · 실제 조치 없이 기록만 재생 · 이 브라우저에서만 보임'}</p>
  <div class="btns"><button value="cancel">취소</button><button value="ok" class="primary" id="cf-ok">실행</button></div>
</form></dialog>
<script type="application/json" id="page-data">${JSON.stringify({ id: vm.id, real: !!real, recorded: !!vm.recorded, simulated: !!vm.simulated, step: a ? a.step : 0, svc: a ? a.svc : null, type: a ? a.type : null, label: a ? a.label : null, actKo: A, sims: a && a.sims ? a.sims : null, recordedAction: a && a.recorded && a.recorded.decisions[0] ? a.recorded.decisions[0].action : null, check, risks: a ? Object.fromEntries(a.allowed.concat(a.type).map((t) => [t, `되돌리기 ${(a.reversibles || {})[t] || a.reversible} · 미회복 시 다음 조치: ${t === a.type ? a.fallback : '담당자 확인'}`])) : null, commands: a ? Object.fromEntries(a.allowed.concat(a.type).map((t) => [t, cmdOf(t)])) : null, phase: vm.phase || null, user: user ? user.name : null, judge: !!judge }).replace(/</g, '\\u003c')}</script>`;
  return layout({ title: vm.title, tab: 'list', body, user, authEnabled, judge, next: `/incidents/${vm.id}` });
}

// ── 검증 결과 ──
function verifyPage({ data, user, authEnabled, judge }) {
  const { ev, pct, sens, models, live, counts, titleOf } = data;
  const b = ev.base, a = ev.agent;
  const sensTable = (g, first) => !sens ? '' : `<div class="tablebox"><table><thead><tr><th>${first}</th><th>알람</th><th>호출</th><th>놓친 장애</th><th>평소 구간 잘못된 알람</th></tr></thead><tbody>
${sens.rows.filter((r) => r.group === g).map((r) => { const on = r.latencyX === sens.chosen.latencyX && r.latencyAddMs === sens.chosen.latencyAddMs && r.pageMin === sens.chosen.pageMin; return `<tr${on ? ' class="on"' : ''}><td>${g.startsWith('응답') ? `평소 ${r.latencyX}배 + ${r.latencyAddMs}ms` : `${r.pageMin}분`}${on ? ' (사용 중)' : ''}</td><td>${r.alerts}</td><td>${r.pages}</td><td>${r.missed}/${r.impact}</td><td>${r.falseBefore}</td></tr>`; }).join('')}</tbody></table></div>`;
  const body = `
<div class="head"><h1>검증 결과</h1><p class="sub">단순 임계값 방식과 비교 · 실험 데이터 ${counts.rcaeval}건, 시나리오 ${counts.scenario}건</p></div>
<div class="grid3">
  <div class="card c-blue"><div class="k">사람을 부른 횟수</div><div class="big">${b.pages.toLocaleString('en-US')} → ${a.pages}건</div><div class="s">단순 방식 → 에이전트 · 단순 방식은 알람마다 호출, 에이전트는 장애당 '즉시 호출' 1번</div></div>
  <div class="card c-mint"><div class="k">놓친 장애</div><div class="big">${b.missed} → ${a.missed}건</div><div class="s">사용자 영향이 있던 장애 기준 (${ev.impactCases}건)</div></div>
  <div class="card c-lav"><div class="k">원인 담당팀을 바로 부른 비율</div><div class="big">${pct(b.owner)} → ${pct(a.owner)}%</div><div class="s">단순 방식 → 에이전트 · 알람이 울린 실험 데이터 ${a.owner.n}건 기준 (${b.owner.ok} → ${a.owner.ok}건)</div></div>
</div>
<div class="grid2">
  <div class="card c-gray"><div class="h4">실험 데이터 (RCAEval ${counts.rcaeval}건)</div><p class="s">장애 주입 실험 데이터. 정답(원인 서비스)이 있어 <b>정확도 측정</b>에 사용</p></div>
  <div class="card c-gray"><div class="h4">직접 띄운 쇼핑몰 (${live}건)</div><p class="s">Online Boutique(구글 공개 예제 쇼핑몰)에 장애를 직접 넣어 <b>알람부터 롤백·회복까지 실제 동작</b> 확인</p></div>
</div>
${models ? `<div class="card c-gray"><div class="h4">AI 모델을 바꾸면? (Gemini 무료 → Claude Sonnet)</div>
<div class="tablebox"><table><thead><tr><th></th><th>Gemini 무료</th><th>Claude Sonnet</th></tr></thead><tbody>
<tr><td>결론(판정)을 낸 사례</td><td>${models.gemini.done}</td><td>${models.claude.done}</td></tr>
<tr><td>원인 서비스 정답</td><td>${models.gemini.root_ok}</td><td>${models.claude.root_ok}</td></tr>
<tr><td>조사 시간 중앙값</td><td>${models.gemini.median_s}초</td><td>${models.claude.median_s}초</td></tr></tbody></table></div>
<p class="note">같은 지시문·같은 조회 도구로 6건만 비교 (화면의 AI 기록은 Gemini). 모델은 설정 한 줄로 바꿀 수 있고, 어느 모델이든 틀리면 규칙 하한선과 온콜 승인이 막음</p></div>` : ''}
<details class="more"><summary>자세히 보기 · 사례별 결과표, 기준을 바꿔도 결과가 유지되는지</summary>
<h2>사례별 결과</h2>
<div class="tablebox"><table class="list"><thead><tr><th>사례</th><th>정답 원인</th><th>단순 방식 담당</th><th>에이전트 담당</th><th>판정</th></tr></thead><tbody>
${ev.rows.filter((x) => x.alerts).map((x) => `<tr><td data-l="사례"><a href="/incidents/${encodeURIComponent(x.id)}">${esc(titleOf(x.id))}</a></td><td data-l="정답 원인">${esc(S(x.truthRoot))}</td>
<td data-l="단순 방식" class="${x.base.ownerOk ? 'ok' : 'no'}">${esc(S(x.base.ownerSvc || '-'))} ${x.base.ownerOk ? '맞음' : '틀림'}</td>
<td data-l="에이전트" class="${x.agent.ownerOk ? 'ok' : x.agent.ownerSvc ? 'no' : ''}">${esc(S(x.agent.ownerSvc || '-'))}${x.agent.ownerSvc ? (x.agent.ownerOk ? ' 맞음' : ' 틀림') : ''}</td>
<td data-l="판정">${badge(x.agent.verdict)} <span class="mute small">알람 ${x.alerts}건</span></td></tr>`).join('')}</tbody></table></div>
<p class="note">시나리오 판정 일치 ${ev.scenarioMatch.ok}/${ev.scenarioMatch.n} (설계 의도 기준) · 대시보드 ${a.dashboard}건, 무시 ${a.ignored}건 · 실험 데이터라 실제 운영 성능을 뜻하지 않음</p>
${sens ? `<h2>기준을 바꿔도 결과가 유지되는지 (민감도 분석)</h2>
<p class="note">RCAEval ${sens.cases}건에서 기준 값만 바꿔 다시 판정. 정답(사용자 영향 장애)은 고정. 정답 정의가 2배+100ms를 쓰므로 그 값에 유리한 면이 있어, '기준을 올리면 무엇을 잃는지'를 보는 용도</p>
${sensTable('응답 시간 배수·하한', '울리는 기준 (호출까지 5분)')}
${sensTable('호출까지 지속 시간', '호출까지 지속 시간 (2배+100ms)')}` : ''}
</details>`;
  return layout({ title: '검증 결과', tab: 'verify', body, user, authEnabled, judge, next: '/verify' });
}

function loginPage({ error, next, user, authEnabled, judge }) {
  const body = `<div class="head"><h1>${judge ? '심사용 로그인' : '온콜 로그인'}</h1><p class="sub">${judge ? '심사용 계정으로 로그인하면 장애 상세에서 승인 · 다른 조치 · 거절을 직접 눌러 볼 수 있음. 모의 실행이라 실제 서버에는 아무것도 하지 않음' : '로그인한 온콜만 실제 조치(롤백·재시작·스케일아웃)를 실행. 로그인하지 않으면 데모 모드'}</p></div>
<form method="post" action="/login" class="card c-gray login">
${error ? `<p class="warn" role="alert">${esc(error)}</p>` : ''}
${authEnabled || judge ? '' : '<p class="warn">서버에 ONCALL_PASSWORD가 설정되지 않아 로그인이 꺼져 있음</p>'}
<input type="hidden" name="next" value="${esc(next || '/')}">
<label>이름 (승인 기록에 남음)<input name="name" autocomplete="name" required maxlength="20"></label>
<label>비밀번호<input name="password" type="password" autocomplete="current-password" required></label>
<button class="primary" type="submit">로그인</button></form>`;
  return layout({ title: judge ? '심사용 로그인' : '온콜 로그인', tab: '', body, user, authEnabled: true, judge });
}

module.exports = { listPage, detailPage, verifyPage, loginPage, chartSvg, esc };
