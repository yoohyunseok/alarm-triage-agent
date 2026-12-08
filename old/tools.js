// 에이전트가 호출하는 조회 도구 (데모용 운영 데이터 = scenarios.js)
// 알람 자체에는 서비스명·알람명·요약만 있고, 지표·배포·런북은 도구로 찾아야 함.
(function (root) {
  const RUNBOOK = {
    checkoutservice: { owner: '주문·결제팀 온콜', actions: ['rollback', 'scaleout', 'hotfix'], note: '주문은 핵심 흐름. 결제 실패는 즉시 공지 대상' },
    paymentservice: { owner: '주문·결제팀 온콜', actions: ['rollback', 'isolate', 'hotfix'], note: '외부 PG 장애 시 결제수단 차단' },
    frontend: { owner: '프론트엔드 온콜', actions: ['rollback', 'scaleout'], note: '트래픽 급증 시 HPA 상한 올려 스케일아웃' },
    cartservice: { owner: '장바구니팀 온콜', actions: ['rollback', 'scaleout', 'hotfix'], note: 'redis 의존' },
    productcatalogservice: { owner: '상품팀 온콜', actions: ['rollback', 'scaleout', 'hotfix'], note: '디스크 정리 스크립트 있음' },
    recommendationservice: { owner: '추천팀 온콜', actions: ['scaleout', 'isolate'], note: '장애 시 추천 영역 숨김 가능(비핵심)' },
    currencyservice: { owner: '플랫폼팀 온콜', actions: ['rollback', 'scaleout'], note: '모든 가격 표시에 쓰임' },
    shippingservice: { owner: '배송팀 온콜', actions: ['isolate', 'hotfix'], note: '외부 배송 API 장애 시 기본 배송비로 우회' },
    emailservice: { owner: '플랫폼팀 온콜', actions: ['hotfix'], note: '비동기 큐, 지연 허용' },
    adservice: { owner: '광고팀 온콜', actions: ['isolate', 'hotfix'], note: '비핵심, 광고 영역 숨김 가능' },
    redis: { owner: '인프라팀 온콜', actions: ['scaleout'], note: '메모리 증설·노드 추가' },
  };
  const ACTION_KO = { rollback: '롤백', scaleout: '스케일아웃', isolate: '기능 차단·우회', hotfix: '핫픽스' };

  function makeTools(ALERTS, group) {
    const last = group.alerts[group.alerts.length - 1];
    const at = new Date(last.startsAt).getTime();
    const v = (f, cmp) => {
      const xs = group.alerts.map((a) => a.values[f]).filter((x) => x != null);
      return xs.length ? xs.reduce((a, b) => cmp(a, b)) : null;
    };
    const first = group.alerts[0].values, lastV = last.values;
    return {
      get_metrics({ service }) {
        if (service !== group.service) return { service, note: '이 알람과 관련 없는 서비스, 현재 정상 범위' };
        const err = v('error_rate', Math.max), lat = v('latency_p99_ms', Math.max);
        const trend = first.error_rate != null && lastV.error_rate != null && group.alerts.length > 1
          ? (lastV.error_rate > first.error_rate ? '상승 중' : '정체') : '단일 측정';
        return {
          service, window: '최근 15분',
          error_rate_5xx_pct: err ?? '수집 안 됨',
          latency_p99_ms: lat ?? '수집 안 됨',
          latency_slo_ms: v('latency_slo_ms', Math.min) ?? '정의 안 됨',
          error_rate_trend: trend,
          forecast_minutes_to_limit: v('minutes_to_limit', Math.min) ?? '예측 불가(데이터 없음)',
          suspected_cause: lastV.cause || '알 수 없음',
          firing_alerts_in_group: group.alerts.length,
        };
      },
      get_recent_deploys({ service }) {
        const d = group.alerts.find((a) => a.values.recent_deploy);
        if (service !== group.service || !d) return { service, deploys_last_2h: [] };
        return { service, deploys_last_2h: [{ version: 'v2.' + (d.id.charCodeAt(2) % 9) + '.1', minutes_ago: d.values.deploy_min_ago, rollback_ready: true }] };
      },
      get_related_alerts({ minutes = 15 } = {}) {
        const win = Math.min(Math.max(minutes, 1), 60) * 60000;
        const others = ALERTS.filter((a) => !group.alerts.includes(a) && Math.abs(new Date(a.startsAt).getTime() - at) <= win && new Date(a.startsAt).getTime() <= at);
        return { window_minutes: minutes, alerts: others.map((a) => ({ service: a.labels.service, env: a.labels.env, alertname: a.labels.alertname, summary: a.annotations.summary, startsAt: a.startsAt })) };
      },
      get_runbook({ service }) {
        const r = RUNBOOK[service];
        if (!r) return { service, owner: '서비스 담당 온콜', standard_actions: [], note: '런북 없음' };
        return { service, owner: r.owner, standard_actions: r.actions.map((k) => ({ type: k, name: ACTION_KO[k] })), note: r.note, maintenance_now: group.alerts.some((a) => a.values.maintenance) };
      },
    };
  }

  const TOOL_DEFS = [
    { name: 'get_metrics', description: '서비스의 최근 15분 지표(5xx 에러율 %, p99 지연, 지연 목표, 에러율 추세, 한계 도달 예측 분, 추정 원인)를 조회한다. 사용자 영향과 긴급성 판단에 쓴다.', input_schema: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'], additionalProperties: false } },
    { name: 'get_recent_deploys', description: '서비스의 최근 2시간 배포 이력과 롤백 가능 여부를 조회한다.', input_schema: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'], additionalProperties: false } },
    { name: 'get_related_alerts', description: '이 알람 직전 N분(최대 60) 동안 다른 서비스에서 울린 알람을 조회한다. 영향 범위와 연쇄 장애 판단에 쓴다.', input_schema: { type: 'object', properties: { minutes: { type: 'integer' } }, required: ['minutes'], additionalProperties: false } },
    { name: 'get_runbook', description: '서비스 런북: 호출 담당자, 정해진 표준 조치(롤백·스케일아웃·기능 차단·핫픽스), 참고 사항.', input_schema: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'], additionalProperties: false } },
  ];
  const item = { type: 'object', properties: { present: { type: 'boolean' }, evidence: { type: 'string' } }, required: ['present', 'evidence'], additionalProperties: false };
  const SUBMIT = {
    name: 'submit_judgment', strict: true,
    description: '조회를 마친 뒤 마지막에 한 번 호출해 판정을 제출한다.',
    input_schema: {
      type: 'object',
      properties: {
        user_impact: item,
        urgency: item,
        actionability: { type: 'object', properties: { present: { type: 'boolean' }, action_type: { type: 'string', enum: ['rollback', 'scaleout', 'isolate', 'hotfix', 'none'] }, evidence: { type: 'string' } }, required: ['present', 'action_type', 'evidence'], additionalProperties: false },
        verdict: { type: 'string', enum: ['즉시 호출', '대시보드'] },
        owner: { type: 'string' },
        action_line: { type: 'string' },
        summary: { type: 'string' },
      },
      required: ['user_impact', 'urgency', 'actionability', 'verdict', 'owner', 'action_line', 'summary'],
      additionalProperties: false,
    },
  };

  const api = { RUNBOOK, ACTION_KO, makeTools, TOOL_DEFS, SUBMIT };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Tools = api;
})(typeof window !== 'undefined' ? window : globalThis);
