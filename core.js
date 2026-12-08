// 판정 파이프라인 v3 (RCAEval RE2 + 규칙 확인용 시나리오)
// 규칙: 반복 알람 묶기 · 테스트 알람 거르기 · 판정 하한선
// LLM: 지표·로그·트레이스·배포 기록·런북 조회 → 원인 서비스, 담당자, 조치 선택과 근거
(function (root) {
  const RE2 = root.RE2 || require('./re2.js');
  const GROUP_MIN = 10;
  const IMPACT = ['HighLatency', 'HighErrorRate'];

  const RUNBOOK = {
    frontend: { owner: '프론트엔드 온콜', actions: ['restart', 'scaleout', 'rollback'], note: '사용자 진입점. 하위 서비스 지연이 그대로 보이므로 원인은 하위에서 먼저 찾는다' },
    checkoutservice: { owner: '주문·결제팀 온콜', actions: ['rollback', 'restart', 'scaleout'], note: '주문 핵심 흐름. payment·email·shipping·currency를 호출한다' },
    paymentservice: { owner: '주문·결제팀 온콜', actions: ['rollback', 'restart'], note: '결제 실패는 즉시 공지 대상' },
    currencyservice: { owner: '플랫폼팀 온콜', actions: ['restart', 'scaleout', 'rollback'], note: '모든 가격 표시와 주문에 쓰여 장애가 넓게 번진다' },
    productcatalogservice: { owner: '상품팀 온콜', actions: ['restart', 'scaleout', 'rollback'], note: '상품 목록·상세·추천이 모두 의존한다' },
    recommendationservice: { owner: '추천팀 온콜', actions: ['restart', 'scaleout', 'rollback'], note: '비핵심 기능. 장애 시 추천 영역을 숨겨도 된다' },
    emailservice: { owner: '플랫폼팀 온콜', actions: ['restart', 'scaleout'], note: '주문 확인 메일. 주문 완료 응답이 이 호출을 기다린다' },
    cartservice: { owner: '장바구니팀 온콜', actions: ['restart', 'scaleout', 'rollback'], note: 'redis 의존' },
    shippingservice: { owner: '배송팀 온콜', actions: ['restart', 'rollback'], note: '배송비 조회' },
    adservice: { owner: '광고팀 온콜', actions: ['restart', 'scaleout'], note: '비핵심 기능' },
    redis: { owner: '인프라팀 온콜', actions: ['restart', 'scaleout'], note: '장바구니 저장소' },
  };
  const ACTION_KO = { restart: '재시작', scaleout: '스케일아웃', rollback: '직전 버전 롤백', none: '조치 없음' };
  const short = (s) => s.replace(/service$/, '');
  const kst = (iso) => new Date(new Date(iso).getTime() + 9 * 3600e3).toISOString().slice(11, 16);

  // ── 에피소드 구성: RCAEval 사례 또는 시나리오(사례 + 덮어쓰기) ──
  function buildEpisode(c, sc) {
    let alerts = RE2.makeAlerts(c);
    const meta = { env: 'prod', maintenance: false, test: false, deploys: [], dropMetrics: [], extraCause: null };
    if (sc) Object.assign(meta, sc.meta || {});
    if (meta.extraCause === 'traffic') {
      c = JSON.parse(JSON.stringify(c));
      const k = Math.floor((c.inject_time - c.t0) / c.bucket_s);
      for (const s of ['frontend', c.label.service]) {
        const r = (c.services[s] || {}).rps; if (r) for (let i = k; i < r.length; i++) if (r[i] != null) r[i] = Math.round(r[i] * 4 * 100) / 100;
      }
      alerts = RE2.makeAlerts(c);
    }
    if (meta.dropMetrics.length) {
      c = JSON.parse(JSON.stringify(c));
      for (const s of meta.dropMetrics) { delete c.services[s]; if (c.traces) delete c.traces[s]; }
      alerts = RE2.makeAlerts(c);
      if (sc.meta.missingAlert) alerts.unshift(missingAlert(c, sc.meta.missingAlert));
    }
    alerts.forEach((a) => {
      a.labels.env = meta.env;
      if (meta.test) { a.labels.alertname = '[TEST] ' + a.labels.alertname; a.annotations.summary = '[점검 테스트] ' + a.annotations.summary; }
      if (meta.maintenance) a.labels.maintenance = 'true';
      if (sc) a.id = sc.id + '#' + a.id.split('#')[1];
    });
    return {
      id: sc ? sc.id : c.id, kind: sc ? 'scenario' : 'rcaeval', title: sc ? sc.title : `${c.label.service} ${c.label.fault} 장애 주입`,
      caseData: c, meta, alerts,
      truth: sc ? sc.truth : { root: c.label.service, fault: c.label.fault, verdict: null, incident: true },
      ref: sc ? sc.ref : null,
    };
  }
  function missingAlert(c, svc) {
    const i = Math.ceil((c.inject_time - c.t0) / c.bucket_s) + 2;
    const t = new Date((c.t0 + i * c.bucket_s) * 1000).toISOString();
    return { id: c.id + '#m', status: 'firing', labels: { alertname: 'TargetMetricsMissing', service: svc, env: 'prod', severity: 'warning' }, annotations: { summary: `${svc} 지표 수집 중단 (스크레이프 실패)` }, startsAt: t, firedAt: t, bucket: i };
  }

  // ── 규칙 1: 같은 서비스 10분 내 반복 알람 묶기 ──
  function groupAlerts(alerts) {
    const groups = [], open = {};
    for (const a of [...alerts].sort((x, y) => x.bucket - y.bucket)) {
      const k = a.labels.service + '|' + a.labels.env, t = new Date(a.firedAt).getTime(), g = open[k];
      if (g && t - g.lastAt <= GROUP_MIN * 60e3) { g.alerts.push(a); g.lastAt = t; }
      else { const ng = { service: a.labels.service, env: a.labels.env, alerts: [a], firstAt: t, lastAt: t }; open[k] = ng; groups.push(ng); }
    }
    groups.forEach((g, i) => { g.id = 'G' + (i + 1); g.kinds = [...new Set(g.alerts.map((a) => a.labels.alertname.replace('[TEST] ', '')))]; });
    return groups;
  }

  // ── 규칙 2: 테스트 알람 거르기 / 규칙 3: 판정 하한선 ──
  // 사용자 영향: 사용자 요청 경로(scope=user)의 지연·5xx 알람만. 내부 서비스 알람은 원인 조사·대시보드용
  // 긴급성: (가) 사용자 영향이 5분 이상 이어짐(5xx 10% 이상이면 바로) (나) 자원이 추세상 1시간 안에 한도 100% (한도 정보가 있을 때만)
  // 즉시 호출 = 사용자 영향 그리고 긴급성. 사용자 경로 지표가 빠졌으면 영향·긴급 모두 있음으로 간주
  const isImpact = (a) => IMPACT.includes(a.labels.alertname.replace('[TEST] ', '')) && a.labels.scope === 'user';
  function resourceEta(c) {
    // 한도(limit)가 있는 자원만 계산: 최근 5분 증가 속도로 100%까지 남은 분
    const res = [];
    for (const [s, m] of Object.entries(c.services || {})) {
      for (const [key, lim, name] of [['mem_mb', m.mem_limit_mb, '메모리'], ['cpu', m.cpu_limit, 'CPU']]) {
        const v = (m[key] || []).filter((x) => x != null);
        if (!lim || v.length < 10) continue;
        const now = v[v.length - 1], before = v[v.length - 11], perMin = (now - before) / 5;
        if (perMin <= 0) continue;
        const eta = (lim - now) / perMin;
        if (eta <= 60) res.push({ service: s, name, now, lim, eta: Math.max(0, Math.round(eta)) });
      }
    }
    return res;
  }
  function ruleCheck(ep, groups) {
    if (ep.meta.env !== 'prod') return { ignore: true, reason: `${ep.meta.env} 환경 알람` };
    if (ep.meta.maintenance && ep.meta.test) return { ignore: true, reason: '점검 중 테스트 알람' };
    const R = RE2.RULE;
    const impactGroups = groups.filter((g) => g.alerts.some(isImpact));
    const missing = groups.some((g) => g.kinds.includes('TargetMetricsMissing'));
    const impact = impactGroups.length > 0 || missing;
    const imp = groups.flatMap((g) => g.alerts.filter(isImpact));
    const longest = imp.reduce((m, a) => Math.max(m, a.annotations.firingBuckets || 0), 0);
    const severeErr = imp.find((a) => a.labels.alertname.endsWith('HighErrorRate') && a.annotations.value >= R.errUrgentPct);
    const sustained = longest >= R.pageBuckets;
    const eta = resourceEta(ep.caseData);
    const urgent = missing || sustained || !!severeErr || (impact && eta.length > 0);
    const mins = (n) => n * (ep.caseData.bucket_s || 30) / 60;
    const urgencyText = missing ? '사용자 경로 지표가 빠져 판단 불가 → 있음으로 간주'
      : severeErr ? `${short(severeErr.labels.service)} 5xx ${(+severeErr.annotations.value).toFixed(1)}% (10% 이상) → 바로 긴급`
      : sustained ? `사용자 영향이 ${mins(longest)}분째 이어짐 (5분 이상)`
      : eta.length ? `${eta.map((e) => `${short(e.service)} ${e.name}가 지금 속도면 약 ${e.eta}분 뒤 한도 도달`).join(', ')}`
      : impact ? `사용자 영향이 ${mins(longest)}분만 이어지고 회복됨 (5분 미만), 한도에 닿을 자원 없음` : '사용자 영향 없음';
    return {
      ignore: false, impact, missing, urgent, longestMin: mins(longest),
      impactText: impactGroups.length ? `사용자 경로 알람: ${impactGroups.map((g) => `${short(g.service)} ${[...new Set(g.alerts.filter(isImpact).map((a) => a.labels.alertname))].join('·')} ${g.alerts.filter(isImpact).length}건`).join(', ')}`
        : missing ? '사용자 경로 지표가 빠진 서비스가 있어 사용자 영향 판단 불가 → 있음으로 간주' : '사용자 경로(frontend와 직접 호출)에서 지연 2배+100ms·5xx 1% 기준을 넘지 않음 (내부·자원 알람만)',
      urgencyText: ep.meta.urgencyText || urgencyText,
      floor: impact && urgent ? '즉시 호출' : '대시보드',
    };
  }

  // ── 에이전트 조회 도구 ──
  function makeTools(ep, groups) {
    const c = ep.caseData, { base, pre } = RE2.baselines(c), n = c.n;
    const post = (arr) => (arr || []).slice(pre).filter((x) => x != null);
    const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
    const pick = (arr, f) => { const v = post(arr); return v.length ? r2(f(v)) : null; };
    const mx = (v) => Math.max(...v);
    const known = new Set([...Object.keys(c.services), ...Object.keys(c.traces || {}), ...Object.keys(RUNBOOK)]);
    const need = (s) => { if (!known.has(s)) throw new Error('모르는 서비스: ' + s + ' (가능: ' + [...known].join(', ') + ')'); };
    return {
      list_alerts() {
        return { window: '장애 전후 24분', groups: groups.map((g) => ({ service: g.service, env: g.env, alert_types: g.kinds, scope: [...new Set(g.alerts.map((a) => a.labels.scope).filter(Boolean))], count: g.alerts.length, first_fired_kst: kst(g.alerts[0].firedAt), sample: g.alerts[0].annotations.summary })) };
      },
      get_metrics({ service }) {
        need(service);
        const m = c.services[service], t = (c.traces || {})[service], b = base[service] || {};
        if (!m && !t) return { service, note: '이 서비스의 지표가 수집되지 않음 (데이터 없음)' };
        return {
          service, compare: '장애 전 중앙값 → 최근 최대값',
          p90_latency_ms: m && m.p90_ms ? [r2(b.p90_ms), pick(m.p90_ms, mx)] : '수집 안 됨',
          error_rate_pct_from_traces: t ? [0, pick(t.err_pct, mx)] : '트레이스 없음',
          cpu_pct: m && m.cpu ? [r2(b.cpu), pick(m.cpu, mx)] : '수집 안 됨',
          ...(m && m.cpu_limit ? { cpu_limit_pct: m.cpu_limit, replicas_now: (m.replicas || []).filter((x) => x != null).slice(-1)[0] } : {}),
          memory_mb: m && m.mem_mb ? [r2(b.mem_mb), pick(m.mem_mb, mx)] : '수집 안 됨',
          sockets: m && m.socket ? [b.socket, pick(m.socket, mx)] : '수집 안 됨',
          requests_per_s: m && m.rps ? [r2(RE2.med((m.rps || []).slice(0, pre))), r2(RE2.med(post(m.rps)))] : '수집 안 됨',
        };
      },
      get_logs({ service }) {
        need(service);
        const l = (c.logs || {})[service];
        if (!l) return { service, note: '로그 없음' };
        return { service, error_or_warning_lines: l.error_lines.slice(0, 5), biggest_rate_changes_per_min: l.template_changes.slice(0, 4) };
      },
      get_trace_calls({ service }) {
        need(service);
        const rel = (c.edges || []).filter((e) => e.from === service || e.to === service).map((e) => ({
          direction: e.from === service ? `${service} → ${e.to} (호출함)` : `${e.from} → ${service} (호출받음)`,
          p90_ms_before: e.p90_ms_before, p90_ms_after: e.p90_ms_after, error_pct_after: e.err_pct_after,
        }));
        return { service, calls: rel.length ? rel : '트레이스에 호출 관계 없음' };
      },
      get_deploy_history({ service }) {
        need(service);
        const d = ep.meta.deploys.filter((x) => x.service === service);
        return { service, deploys_last_24h: d.length ? d : [], note: d.length ? '' : '최근 24시간 배포 없음' };
      },
      get_runbook({ service }) {
        need(service);
        const r = RUNBOOK[service] || { owner: '서비스 담당 온콜', actions: ['restart'], note: '' };
        return { service, owner: r.owner, allowed_actions: r.actions.map((k) => ({ type: k, name: ACTION_KO[k] })), note: r.note, policy: 'AI는 재시작·스케일아웃·직전 버전 롤백만 준비하고, 실행은 온콜 승인 후에만 한다' };
      },
    };
  }

  const TOOL_DEFS = [
    ['list_alerts', '이 사건 시간대에 울린 알람 묶음 전체(서비스, 알람 종류, 건수, 처음 울린 시각)를 본다.', {}],
    ['get_metrics', '서비스의 지표를 장애 전 중앙값과 최근 최대값으로 비교한다: p90 응답 시간, 5xx 오류율, CPU(컨테이너 CPU 한도가 있으면 한도와 현재 복제본 수도), 메모리, 소켓 수, 요청 수.', { service: { type: 'string' } }],
    ['get_logs', '서비스 로그에서 에러·경고 줄과 장애 전후 빈도가 크게 바뀐 메시지를 본다.', { service: { type: 'string' } }],
    ['get_trace_calls', '트레이스에서 이 서비스가 호출하거나 호출받는 관계와, 그 호출의 장애 전후 p90 지연·오류율을 본다. 지연이 어디서 시작됐는지 추적할 때 쓴다.', { service: { type: 'string' } }],
    ['get_deploy_history', '서비스의 최근 24시간 배포 기록을 본다. 롤백 판단에 쓴다.', { service: { type: 'string' } }],
    ['get_runbook', '서비스 런북: 호출 담당자, 허용된 조치(재시작·스케일아웃·롤백), 참고 사항.', { service: { type: 'string' } }],
  ].map(([name, description, props]) => ({ name, description, strict: true, input_schema: { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false } }));

  const item = { type: 'object', properties: { present: { type: 'boolean' }, evidence: { type: 'string' } }, required: ['present', 'evidence'], additionalProperties: false };
  const SUBMIT = {
    name: 'submit_judgment', strict: true, description: '조사를 마치면 마지막에 한 번 호출해 판정을 제출한다.',
    input_schema: {
      type: 'object', additionalProperties: false,
      required: ['root_cause_service', 'root_cause_evidence', 'user_impact', 'urgency', 'actionability', 'verdict', 'action', 'fallback_action', 'summary'],
      properties: {
        root_cause_service: { type: 'string' }, root_cause_evidence: { type: 'string' },
        user_impact: item, urgency: item, actionability: item,
        verdict: { type: 'string', enum: ['즉시 호출', '대시보드'] },
        action: { type: 'object', additionalProperties: false, required: ['type', 'reason', 'expected_effect'], properties: { type: { type: 'string', enum: ['restart', 'scaleout', 'rollback', 'none'] }, reason: { type: 'string' }, expected_effect: { type: 'string' } } },
        fallback_action: { type: 'string', enum: ['restart', 'scaleout', 'rollback', 'none'] },
        summary: { type: 'string' },
      },
    },
  };

  // ── 규칙 하한선 적용 ──
  function applyFloor(floor, llmVerdict) {
    if (floor === '즉시 호출' && llmVerdict !== '즉시 호출')
      return { verdict: '즉시 호출', review: true, note: `AI는 '${llmVerdict}'로 봤지만 규칙상 사용자 영향이 있어 낮추지 않음 → 온콜이 함께 검토` };
    if (floor === '대시보드' && llmVerdict === '즉시 호출')
      return { verdict: '즉시 호출', review: true, note: '규칙상 대시보드지만 AI가 조회 근거로 올림 → 온콜이 승인 시 확인' };
    return { verdict: llmVerdict, review: false, note: '규칙 하한선과 일치' };
  }

  // ── LLM 없이 돌리는 규칙 모드 (비교·대체용) ──
  function ruleJudge(ep) {
    const groups = groupAlerts(ep.alerts), rc = ruleCheck(ep, groups);
    if (rc.ignore) return { verdict: '무시', ignoreReason: rc.reason, groups, rule: rc, calls: [] };
    // 원인 추정: 가장 먼저 알람이 울린 서비스 (단순 규칙)
    const first = groups[0];
    const root = first ? first.service : null;
    const dep = ep.meta.deploys.find((d) => d.service === root);
    const act = dep ? 'rollback' : 'restart';
    return {
      mode: 'rule', groups, rule: rc, calls: [], verdict: rc.floor, review: false, floorNote: '규칙 판정',
      root, owner: root ? (RUNBOOK[root] || {}).owner : null,
      checklist: {
        user_impact: { present: rc.impact, evidence: rc.impactText },
        urgency: { present: rc.urgent, evidence: rc.urgencyText },
        actionability: { present: true, evidence: dep ? `${dep.minutes_ago}분 전 배포 → 롤백 가능` : '런북의 재시작 적용 가능' },
      },
      rootEvidence: '규칙 모드: 가장 먼저 알람이 울린 서비스를 원인으로 봄',
      action: { type: act, reason: dep ? '최근 배포' : '런북 기본 조치', expected_effect: '지표가 장애 전 수준으로 돌아옴' }, fallback: act === 'restart' ? 'scaleout' : 'restart',
      summary: `${root || '알 수 없음'} 알람 ${first ? first.alerts.length : 0}건. ${rc.floor === '즉시 호출' ? '사용자 영향이 이어져 바로 호출' : rc.impact ? '사용자 영향이 짧게 끝나 대시보드' : '사용자 영향이 없어 대시보드'}`,
    };
  }

  // ── 모의 실행: 장애 유형별 회복 가정표 ──
  const RECOVERY = {
    cpu: ['restart', 'scaleout'], mem: ['restart'], disk: ['restart'], delay: ['restart'], loss: ['restart'], socket: ['restart'],
    deploy: ['rollback'], traffic: ['scaleout'],
  };
  function simulate(ep, judged, actionType) {
    const truthRoot = ep.truth.root, fault = ep.truth.cause || ep.truth.fault;
    const target = judged.root;
    const assumeRecovery = target === truthRoot && (RECOVERY[fault] || []).includes(actionType);
    const c = ep.caseData, { base } = RE2.baselines(c);
    const watch = (judged.groups.find((g) => g.alerts.some(isImpact)) || judged.groups.find((g) => g.kinds.some((k) => IMPACT.includes(k))) || judged.groups[0] || {}).service || target;
    const m = (c.services[watch] || {}), b = base[watch] || {};
    const metric = m.p90_ms && b.p90_ms ? ['p90 응답 시간', 'ms', b.p90_ms, Math.max(...(m.p90_ms.slice(-6).filter((x) => x != null)))] : m.cpu ? ['CPU', '%', b.cpu, Math.max(...m.cpu.slice(-6).filter((x) => x != null))] : ['p90 응답 시간', 'ms', 1, 1];
    const [label, unit, before, now] = metric;
    const steps = Array.from({ length: 6 }, (_, i) => {
      const k = assumeRecovery ? Math.max(0, 1 - (i + 1) / 4) : 1;
      const noise = 1 + 0.05 * Math.sin(i * 1.7);
      return Math.round((before + (now - before) * k) * noise * 100) / 100;
    });
    let ok = assumeRecovery;
    let recovery = null;
    let message = ok ? `${ACTION_KO[actionType]} 후 3분 안에 ${short(watch)} ${label}이 장애 전 수준으로 돌아왔어요` : `${ACTION_KO[actionType]} 후 5분이 지나도 ${short(watch)} ${label}이 그대로예요. 다음 조치를 제안해요`;
    if (ep.id === 'S1_deploy_rollback') {
      const threshold = before * 1.2, requiredMinutes = 3;
      let consecutive = 0;
      const passedAt = steps.findIndex((value) => {
        consecutive = value <= threshold ? consecutive + 1 : 0;
        return consecutive === requiredMinutes;
      }) + 1;
      ok = passedAt > 0;
      recovery = { threshold, requiredMinutes, passedAt };
      message = ok ? `회복 통과 · 실행 ${passedAt}분에 기준 충족` : `회복 실패 · ${steps.length}분 안에 기준을 연속으로 충족하지 못했어요`;
    }
    return {
      action: actionType, target, ok, watch, label, unit, baseline: Math.round(before * 100) / 100, before: Math.round(now * 100) / 100, after: steps,
      message, recovery,
      assumption: '모의 실행: 실제 서버 대신 장애 유형별 회복 가정표로 결과를 만듦',
    };
  }

  const api = { RUNBOOK, ACTION_KO, buildEpisode, groupAlerts, ruleCheck, makeTools, TOOL_DEFS, SUBMIT, applyFloor, ruleJudge, simulate, RECOVERY, IMPACT, isImpact, resourceEta, kst, short };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Core = api;
})(typeof window !== 'undefined' ? window : globalThis);
