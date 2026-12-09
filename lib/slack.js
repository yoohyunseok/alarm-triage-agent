// Slack 메시지 만들기 (Block Kit 형식). 서버(server.js)가 실제 Slack으로 보내는 메시지와
// 이전 데모 화면(index.html)의 'Slack 메시지' 카드, 새 웹 화면의 요약 문구가 같은 함수로 만들어진다.
// 1차: 규칙 판정이 나오자마자 보냄 (AI를 기다리지 않음)
// 2차: 같은 메시지에 AI 원인 분석을 덧붙임 (봇 토큰이 있으면 chat.update, 웹훅만 있으면 새 메시지)
// 버튼: 승인 · 다른 조치 · 거절은 Slack 안에서 바로 누름(Slack 앱 Interactivity 필요), '자세히 보기'는 웹 상세 페이지 링크
(function (root) {
  const Core = root.Core || require('../core.js');
  const A = Core.ACTION_KO, S = Core.short;
  const ACT_SHORT = { rollback: '롤백', restart: '재시작', scaleout: '스케일아웃' };
  const SVC_KO = { frontend: '사이트 응답', checkoutservice: '주문 처리', currencyservice: '환율 변환', cartservice: '장바구니', productcatalogservice: '상품 조회', recommendationservice: '상품 추천', emailservice: '주문 메일', paymentservice: '결제', shippingservice: '배송비 조회', adservice: '광고', redis: '장바구니 저장소' };
  const KIND_KO = { HighLatency: '지연', HighErrorRate: '오류 증가', CPUHigh: 'CPU 급증', MemoryHigh: '메모리 급증', SocketHigh: '연결 수 급증' };
  const ICON = { '즉시 호출': ':red_circle:', '대시보드': ':large_yellow_circle:', '무시': ':white_circle:', '알람 없음': ':white_circle:' };
  const num = (x) => (x == null ? '-' : Math.round(x).toLocaleString('en-US'));
  const team = (owner) => (owner || '-').replace(/ 온콜$/, '');
  const hhmm = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(11, 16);
  const count = (r) => r.groups.reduce((s, g) => s + g.alerts.length, 0);
  const roughX = (x) => (x >= 20 ? Math.round(x / 10) * 10 : Math.round(x));

  // 알람에서 사람이 읽을 요약을 뽑는다: 제목 "주문 처리 지연 (평소 대비 약 90배)", 응답 시간 22ms → 2,020ms, 에러율, 담당
  // opt.baseMs: 평소 응답 시간을 따로 아는 경우(실제 환경 기록), opt.errPct: 실제 에러율을 아는 경우
  function describe(ep, r, opt = {}) {
    // 사용자 경로(scope=user) 알람이 있으면 그것만, 라벨이 없는 기록(실제 환경 12/8)은 전부 본다
    const all = ep.alerts.filter((a) => Core.IMPACT.includes(a.labels.alertname.replace('[TEST] ', '')));
    const impact = all.some((a) => a.labels.scope === 'user') ? all.filter((a) => a.labels.scope === 'user') : all.filter((a) => !a.labels.scope);
    const baseOf = (a) => {
      const v = a.annotations.value;
      if (a.annotations.ratio) return v / a.annotations.ratio;
      const m = String(a.annotations.summary || '').match(/(?:평소|중앙값) ([\d.]+)ms/);
      return m ? +m[1] : null;
    };
    const lat = impact.filter((a) => a.labels.alertname.endsWith('HighLatency') && a.annotations.value != null);
    const errA = impact.filter((a) => a.labels.alertname.endsWith('HighErrorRate') && a.annotations.value != null);
    const ratioOf = (a) => { const b = baseOf(a); return b ? a.annotations.value / b : 0; };
    const main = [...lat].sort((a, b) => ratioOf(b) - ratioOf(a))[0] || errA[0] || ep.alerts[0];
    const svc = main ? main.labels.service : r.root;
    const same = lat.filter((a) => a.labels.service === svc);
    const peakMs = same.length ? Math.max(...same.map((a) => a.annotations.value)) : null;
    const baseMs = opt.baseMs != null ? opt.baseMs : main && lat.includes(main) ? baseOf(main) : null;
    const x = peakMs && baseMs ? peakMs / baseMs : null;
    const errPct = opt.errPct != null ? opt.errPct : errA.length ? Math.max(...errA.map((a) => a.annotations.value)) : null;
    const kind = main ? KIND_KO[main.labels.alertname.replace('[TEST] ', '')] || main.labels.alertname : '';
    const title = main ? `${SVC_KO[svc] || S(svc)} ${kind}${x && x >= 1.5 ? ` (평소 대비 약 ${roughX(x)}배)` : ''}` : ep.title;
    const errText = errPct != null ? `에러율 ${Math.round(errPct * 10) / 10}%` : '에러율 1% 미만';
    const latText = peakMs != null && baseMs != null ? `응답 시간 ${num(baseMs)}ms → ${num(peakMs)}ms` : null;
    const line = [latText, errText, `담당 ${team(r.owner)}`].filter(Boolean).join(' · ');
    return { title, svc, baseMs, peakMs, times: x, errPct, errText, latText, line, team: team(r.owner), alerts: count(r), groups: r.groups.length };
  }

  const linkButton = (url, text = '자세히 보기') => (url ? { type: 'button', action_id: 'open_detail', text: { type: 'plain_text', text }, url } : null);
  const actions = (els) => { const e = els.filter(Boolean); return e.length ? [{ type: 'actions', elements: e }] : []; };

  // 승인 버튼 묶음 (value = 장애 id|단계|조치). Slack에서 누르면 서버 /slack/actions 로 온다
  function approvalButtons(incId, step, r, { allowed } = {}) {
    const act = r.action.type, svc = r.root;
    const v = (t) => `${incId}|${step}|${t}`;
    const others = (allowed || ((Core.RUNBOOK[svc] || {}).actions || [])).filter((t) => t !== act && ACT_SHORT[t]);
    return [
      { type: 'button', action_id: 'approve', style: 'primary', text: { type: 'plain_text', text: `${ACT_SHORT[act] || A[act]} 승인` }, value: v(act),
        confirm: { title: { type: 'plain_text', text: '조치 실행 확인' }, text: { type: 'mrkdwn', text: `*${svc} ${A[act]}* 을 실행함. 되돌릴 수 있는 조치` }, confirm: { type: 'plain_text', text: '실행' }, deny: { type: 'plain_text', text: '취소' } } },
      others.length ? { type: 'static_select', action_id: 'alt', placeholder: { type: 'plain_text', text: '다른 조치' }, options: others.map((t) => ({ text: { type: 'plain_text', text: `${A[t]} (${S(svc)})` }, value: v(t) })) } : null,
      { type: 'button', action_id: 'reject', style: 'danger', text: { type: 'plain_text', text: '거절' }, value: v('none') },
    ].filter(Boolean);
  }
  const decidedText = (d) => `${d.status === '거절' ? '거절됨' : d.status === '다른 조치' ? '다른 조치 승인됨' : '승인됨'} · ${d.by} · ${d.via} · ${hhmm(d.at)}${d.action && d.action !== 'none' ? ` (${A[d.action]})` : ''}`;

  // 1차 메시지: 규칙 판정 (AI 조사 전)
  // opt: { detailUrl, aiPending }
  function ruleMessage(ep, r, { detailUrl = '', aiPending = true, desc } = {}) {
    if (r.verdict === '무시') {
      return { text: `무시: ${r.ignoreReason}`, blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*${ICON['무시']} 무시 · ${ep.title}*\n${r.ignoreReason} · 담당자 호출 없음` } }] };
    }
    const d = desc || describe(ep, r);
    return {
      text: `${r.verdict}: ${d.title}`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*${ICON[r.verdict] || ''} ${r.verdict} · ${d.title}*\n${d.line}` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `관련 알람 ${d.alerts}건 → 장애 1건으로 묶음 · 규칙 판정${aiPending ? ' · AI 원인 분석 중' : ''}` }] },
        ...actions([linkButton(detailUrl)]),
      ],
    };
  }

  // 2차 메시지: 1차 내용 + AI 원인 분석 (+ 승인 버튼 또는 결정 결과)
  // opt: { detailUrl, incId, step, decision, aiAt, desc }
  function aiMessage(ep, r, { detailUrl = '', demoUrl = '', incId = ep.id, step = 0, decision = null, aiAt = null, desc } = {}) {
    const url = detailUrl || (demoUrl ? `${demoUrl.replace(/#.*$/, '')}#ep-${ep.id}` : '');
    if (r.aiSkipped || (!r.action && !r.aiFailed)) return null;
    const head = ruleMessage(ep, r, { aiPending: false, desc });
    const when = aiAt ? `${hhmm(aiAt)} ` : '';
    if (r.aiFailed) {
      return { text: `AI 조사 실패, 규칙 판정만 적용: ${r.verdict}`, blocks: [
        ...head.blocks.filter((b) => b.type !== 'actions'),
        { type: 'divider' },
        { type: 'section', text: { type: 'mrkdwn', text: `*:warning: ${when}AI 원인 분석 실패 · 규칙 판정만 적용*\n실패 사유 ${r.aiFailKind} · 담당은 처음 울린 서비스 기준(${r.root || '-'})이라 틀릴 수 있음\n런북(장애 대응 매뉴얼) 기본 조치: ${A[r.action.type]}` } },
        ...actions([linkButton(url)]),
      ] };
    }
    const act = `${S(r.root)} ${A[r.action.type] || r.action.type}`;
    const blocks = [
      ...head.blocks.filter((b) => b.type !== 'actions'),
      { type: 'divider' },
      { type: 'section', text: { type: 'mrkdwn', text: `*:mag: ${when}AI 원인 분석 추가*\n*원인* ${r.root} · ${r.rootEvidence}\n*추천 조치* ${act} · 되돌리기 가능${r.fallback && A[r.fallback] ? ` · 안 되면 ${A[r.fallback]}` : ''}` } },
    ];
    if (r.review) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `:eyes: ${r.floorNote}` }] });
    if (decision && decision.status !== '대기') {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `*${decidedText(decision)}*` }] });
      blocks.push(...actions([linkButton(url)]));
    } else if (r.verdict === '즉시 호출') {
      blocks.push({ type: 'actions', elements: [...approvalButtons(incId, step, r), linkButton(url)].filter(Boolean) });
    } else {
      blocks.push(...actions([linkButton(url, '근무 시간에 확인')]));
    }
    return { text: `AI 원인 분석: ${r.root} · ${act} 승인 요청`, blocks };
  }

  // 스레드 답글: 승인, 실행, 회복 확인
  const threadText = {
    decided: (d) => `${d.by} ${d.status === '거절' ? '거절' : `${A[d.action]} 승인`} (${d.via})`,
    executed: (type, res) => `${ACT_SHORT[type] || A[type]} 실행 완료${res && res.from != null && res.to != null ? ` (${res.from} → ${res.to})` : ''}. 3분간 회복 여부 확인 중`,
    failed: (type, err) => `${A[type]} 실행 실패: ${err}`,
    recovered: (baseMs) => `*회복 확인* 응답 시간 평소 수준${baseMs != null ? `(${num(baseMs)}ms)` : ''} 3분 연속 유지`,
    notRecovered: (next) => `6분이 지나도 회복 기준 미달${next ? ` · 다음 조치(${A[next]}) 승인 요청` : ' · 더 시도할 조치가 없어 담당자가 직접 확인'}`,
  };
  function threadMessage(text, { detailUrl = '', linkText, buttons } = {}) {
    return { text: text.replace(/\*/g, ''), blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }, ...actions([...(buttons || []), linkText ? linkButton(detailUrl, linkText) : null])] };
  }

  const api = { ruleMessage, aiMessage, approvalButtons, threadMessage, threadText, describe, decidedText, SVC_KO, ACT_SHORT, team };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SlackMsg = api;
})(typeof window !== 'undefined' ? window : globalThis);
