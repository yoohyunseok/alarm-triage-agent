// 장애 알람 1차 판별 엔진 (규칙 기반, LLM 확신도 미사용)
// 기준: Google SRE Book 6장 호출 기준 + 우아한형제들 '우아~한 장애대응'(2021) 1차 조치
(function (root) {
  const RULES = {
    groupWindowMin: 10,       // 같은 서비스 10분 내 반복 알람은 하나로 묶음
    errorRatePct: 1.0,        // 사용자 영향: 5xx 에러율 1% 이상
    urgencyMin: 60,           // 긴급성: 1시간 내 한계 도달
    margin: 0.2,              // 기준값 ±20% 이내는 '있음'으로 간주(보수적)
  };

  const OWNERS = {
    frontend: '프론트엔드 온콜',
    checkoutservice: '주문·결제팀 온콜',
    paymentservice: '주문·결제팀 온콜',
    cartservice: '장바구니팀 온콜',
    productcatalogservice: '상품팀 온콜',
    recommendationservice: '추천팀 온콜',
    currencyservice: '플랫폼팀 온콜',
    shippingservice: '배송팀 온콜',
    emailservice: '플랫폼팀 온콜',
    adservice: '광고팀 온콜',
    redis: '인프라팀 온콜',
  };

  const fmtPct = (v) => (v == null ? '데이터 없음' : v.toFixed(v < 1 ? 2 : 1) + '%');

  // 1) 같은 서비스·환경의 10분 내 반복 알람 묶기
  function groupAlerts(alerts) {
    const sorted = [...alerts].sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
    const open = {};
    const groups = [];
    for (const a of sorted) {
      const key = a.labels.service + '|' + a.labels.env;
      const t = new Date(a.startsAt).getTime();
      const g = open[key];
      if (g && t - g.lastAt <= RULES.groupWindowMin * 60000) {
        g.alerts.push(a);
        g.lastAt = t;
      } else {
        const ng = { id: 'G' + (groups.length + 1), service: a.labels.service, env: a.labels.env, alerts: [a], firstAt: t, lastAt: t };
        open[key] = ng;
        groups.push(ng);
      }
    }
    return groups;
  }

  // 묶인 알람에서 가장 나쁜 값을 대표값으로
  function worst(alerts) {
    const pick = (f, cmp) => {
      const vals = alerts.map((a) => a.values[f]).filter((v) => v != null);
      return vals.length ? vals.reduce((x, y) => cmp(x, y)) : null;
    };
    const any = (f) => alerts.some((a) => a.values[f]);
    return {
      error_rate: pick('error_rate', Math.max),
      latency_p99_ms: pick('latency_p99_ms', Math.max),
      latency_slo_ms: pick('latency_slo_ms', Math.min),
      minutes_to_limit: pick('minutes_to_limit', Math.min),
      maintenance: any('maintenance'),
      test: alerts.every((a) => a.values.test),
      recent_deploy: any('recent_deploy'),
      deploy_min_ago: pick('deploy_min_ago', Math.min),
      cause: (alerts.find((a) => a.values.cause) || { values: {} }).values.cause || null,
    };
  }

  function judgeImpact(v) {
    const lo = RULES.errorRatePct * (1 - RULES.margin);
    const parts = [];
    let yes = false, borderline = false, missing = false;
    if (v.error_rate == null && v.latency_p99_ms == null) {
      return { yes: true, missing: true, text: '에러율·지연 데이터 없음 → 보수적으로 영향 있음' };
    }
    if (v.error_rate == null) { missing = true; parts.push('에러율 데이터 없음'); }
    else if (v.error_rate >= RULES.errorRatePct) { yes = true; parts.push(`5xx 에러율 ${fmtPct(v.error_rate)} ≥ 기준 1%`); }
    else if (v.error_rate >= lo) { yes = true; borderline = true; parts.push(`5xx 에러율 ${fmtPct(v.error_rate)}, 기준 1%의 ±20% 이내`); }
    else parts.push(`5xx 에러율 ${fmtPct(v.error_rate)} < 기준 1%`);

    if (v.latency_p99_ms != null && v.latency_slo_ms) {
      const r = v.latency_p99_ms / v.latency_slo_ms;
      if (r >= 1) { yes = true; parts.push(`p99 지연 ${v.latency_p99_ms}ms ≥ 목표 ${v.latency_slo_ms}ms`); }
      else if (r >= 1 - RULES.margin) { yes = true; borderline = true; parts.push(`p99 지연 ${v.latency_p99_ms}ms, 목표 ${v.latency_slo_ms}ms의 ±20% 이내`); }
      else parts.push(`p99 지연 ${v.latency_p99_ms}ms < 목표 ${v.latency_slo_ms}ms`);
    }
    if (!yes && missing) { yes = true; parts.push('→ 데이터 부족, 보수적으로 영향 있음'); }
    return { yes, borderline, missing, text: parts.join(' · ') };
  }

  function judgeUrgency(v) {
    const m = v.minutes_to_limit;
    if (m == null) return { yes: true, missing: true, text: '한계 도달 예측 데이터 없음 → 보수적으로 긴급' };
    if (m <= 0) return { yes: true, text: '이미 한계 도달(에러 예산·용량 소진)' };
    if (m <= RULES.urgencyMin) return { yes: true, text: `현재 추세면 약 ${m}분 뒤 한계 도달 (1시간 이내)` };
    if (m <= RULES.urgencyMin * (1 + RULES.margin)) return { yes: true, borderline: true, text: `약 ${m}분 뒤 한계 도달, 기준 1시간의 ±20% 이내` };
    return { yes: false, text: `약 ${m >= 120 ? Math.round(m / 60) + '시간' : m + '분'} 뒤 한계 도달 (1시간 넘게 여유)` };
  }

  function judgeAction(v) {
    if (v.recent_deploy) return { yes: true, kind: 'rollback', text: `${v.deploy_min_ago != null ? v.deploy_min_ago + '분 전 ' : ''}배포 있음 → 롤백 가능` };
    if (v.cause === 'traffic' || v.cause === 'cpu' || v.cause === 'memory')
      return { yes: true, kind: 'scaleout', text: v.cause === 'traffic' ? '트래픽 급증 → 스케일아웃 가능' : `${v.cause.toUpperCase()} 포화 → 스케일아웃 가능` };
    if (v.cause === 'dependency') return { yes: true, kind: 'isolate', text: '외부 의존성 장애 → 해당 기능 차단·우회 가능' };
    if (v.cause) return { yes: true, kind: 'hotfix', text: '정해진 자동 조치 없음 → 핫픽스 판단 필요' };
    return { yes: true, kind: 'hotfix', missing: true, text: '원인 정보 없음 → 보수적으로 조치 가능, 핫픽스 판단 필요' };
  }

  const ACTION_LINE = {
    rollback: '직전 배포를 먼저 롤백하고, 원인 분석은 복구 뒤에 진행',
    scaleout: '해당 서비스 인스턴스를 스케일아웃해 부하부터 낮추기',
    isolate: '장애 난 의존 기능을 차단·우회해 핵심 흐름(주문·결제) 보호',
    hotfix: '최근 변경과 로그를 확인해 핫픽스 여부 결정, 필요시 공지',
  };

  function judgeGroup(g) {
    const v = worst(g.alerts);
    const steps = [];
    const n = g.alerts.length;
    steps.push({
      key: 'group', label: '반복 알람 묶기', state: n > 1 ? 'info' : 'pass',
      text: n > 1 ? `${g.service} 알람 ${n}건을 10분 내 반복으로 묶음 → 영향 범위 근거` : '단일 알람 (10분 내 반복 없음)',
    });

    const ignoreReason = g.env !== 'prod' ? `${g.env} 환경 알람` : v.maintenance && v.test ? '점검 중 테스트 알람' : null;
    steps.push({ key: 'ignore', label: '무시 조건', state: ignoreReason ? 'hit' : 'pass', text: ignoreReason ? ignoreReason + ' → 무시' : (v.maintenance ? '점검 중이지만 테스트 알람 아님 → 계속 판정' : '운영 환경 실제 알람') });

    let verdict, impact, urgency, action;
    if (ignoreReason) {
      verdict = '무시';
    } else {
      impact = judgeImpact(v);
      urgency = judgeUrgency(v);
      action = judgeAction(v);
      steps.push({ key: 'impact', label: '사용자 영향', state: impact.yes ? 'hit' : 'pass', borderline: impact.borderline || impact.missing, text: impact.text + (n > 1 ? ` (알람 ${n}건)` : '') });
      steps.push({ key: 'urgency', label: '긴급성', state: urgency.yes ? 'hit' : 'pass', borderline: urgency.borderline || urgency.missing, text: urgency.text });
      steps.push({ key: 'action', label: '조치 가능성', state: 'info', borderline: action.missing, text: action.text });
      verdict = impact.yes && urgency.yes ? '즉시 호출' : '대시보드';
    }

    const owner = OWNERS[g.service] || '서비스 담당 온콜';
    const actionLine = action ? ACTION_LINE[action.kind] : null;
    return {
      ...g, values: v, steps, verdict, owner: verdict === '무시' ? null : owner,
      actionLine, actionKind: action ? action.kind : 'none',
      confirm: verdict === '즉시 호출' ? '온콜 실시간 승인' : verdict === '대시보드' ? '근무 시간 확인' : '확인 불필요',
      summary: summarize(verdict, g, impact, urgency, action),
    };
  }

  function summarize(verdict, g, impact, urgency, action) {
    if (verdict === '무시') return `${g.service}: 운영 영향 없는 알람이라 무시합니다.`;
    if (verdict === '즉시 호출') return `${g.service}: 사용자 영향과 1시간 내 한계 도달이 모두 있어 지금 담당자를 호출합니다.`;
    return `${g.service}: ${impact.yes ? '사용자 영향은 있지만 한계까지 여유가 있어' : '사용자 영향이 기준 아래라'} 대시보드에 올리고 근무 시간에 확인합니다.`;
  }

  // 단순 임계값 방식: 묶지 않고, 환경 구분 없이 임계값 넘으면 알람마다 호출
  function baselinePages(a) {
    const v = a.values;
    return (v.error_rate != null && v.error_rate >= RULES.errorRatePct) ||
      (v.latency_p99_ms != null && v.latency_slo_ms && v.latency_p99_ms >= v.latency_slo_ms);
  }

  function run(alerts) {
    const groups = groupAlerts(alerts).map(judgeGroup);
    const incidents = groups.filter((g) => g.alerts.some((a) => a.truth && a.truth.incident));
    const base = {
      pages: alerts.filter(baselinePages).length,
      missed: incidents.filter((g) => !g.alerts.some(baselinePages)).length,
    };
    const agent = {
      pages: groups.filter((g) => g.verdict === '즉시 호출').length,
      missed: incidents.filter((g) => g.verdict !== '즉시 호출').length,
    };
    const labeled = groups.filter((g) => g.alerts[0].truth && g.alerts[0].truth.verdict);
    const agree = labeled.filter((g) => g.alerts[0].truth.verdict === g.verdict).length;
    return { groups, stats: { alerts: alerts.length, groups: groups.length, incidents: incidents.length, base, agent, agree, labeled: labeled.length } };
  }

  const api = { RULES, OWNERS, groupAlerts, judgeGroup, baselinePages, run };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Engine = api;
})(typeof window !== 'undefined' ? window : globalThis);
