// 직접 설계한 시나리오 알람 (Prometheus Alertmanager 알람 모양)
// 서비스는 RCAEval RE1 Online Boutique 구성, 장애 유형은 RE1 주입 유형(cpu·mem·disk·delay·loss)을 참고.
// truth = 설계 의도(내부 정답). 실제 일치율은 사수·현업자 판정으로 따로 비교 예정.
(function (root) {
  const day = '2026-12-06T';
  let n = 0;
  function A(time, service, env, alertname, values, truth, extra = {}) {
    n += 1;
    return {
      id: 'A' + String(n).padStart(2, '0'),
      status: 'firing',
      labels: { alertname, service, env, severity: extra.severity || 'warning', namespace: env === 'prod' ? 'boutique' : 'boutique-dev' },
      annotations: { summary: extra.summary || '' },
      startsAt: day + time + ':00+09:00',
      values,
      truth,
      sample: !!extra.sample,
    };
  }
  const T = (verdict, incident) => ({ verdict, incident });

  const ALERTS = [
    // ── 12/7 사수 검토용 샘플 5건 ──
    A('10:00', 'checkoutservice', 'prod', 'High5xxRate', { error_rate: 2.1, latency_p99_ms: 420, latency_slo_ms: 500, minutes_to_limit: 25, recent_deploy: true, deploy_min_ago: 12, cause: 'deploy' }, T('즉시 호출', true), { sample: true, severity: 'critical', summary: '주문 API 5xx 증가 (배포 12분 후)' }),
    A('10:03', 'checkoutservice', 'prod', 'High5xxRate', { error_rate: 3.4, latency_p99_ms: 460, latency_slo_ms: 500, minutes_to_limit: 18, recent_deploy: true, deploy_min_ago: 15, cause: 'deploy' }, T('즉시 호출', true), { sample: true, severity: 'critical', summary: '주문 API 5xx 계속 증가' }),
    A('10:07', 'checkoutservice', 'prod', 'High5xxRate', { error_rate: 4.2, latency_p99_ms: 490, latency_slo_ms: 500, minutes_to_limit: 12, recent_deploy: true, deploy_min_ago: 19, cause: 'deploy' }, T('즉시 호출', true), { sample: true, severity: 'critical', summary: '주문 API 5xx 4% 돌파' }),
    A('10:20', 'recommendationservice', 'prod', 'HighLatencyP99', { error_rate: 0.1, latency_p99_ms: 880, latency_slo_ms: 800, minutes_to_limit: 300, cause: 'cpu' }, T('대시보드', false), { sample: true, summary: '추천 API p99 지연 목표 초과' }),
    A('10:30', 'cartservice', 'dev', 'High5xxRate', { error_rate: 12.0, latency_p99_ms: 900, latency_slo_ms: 500, minutes_to_limit: 5, cause: 'bug' }, T('무시', false), { sample: true, severity: 'critical', summary: '개발 환경 장바구니 5xx 급증' }),
    A('10:40', 'frontend', 'prod', 'ErrorRateRising', { error_rate: 0.9, latency_p99_ms: 310, latency_slo_ms: 500, minutes_to_limit: 40, cause: 'traffic' }, T('즉시 호출', true), { sample: true, summary: '트래픽 급증, 에러율 0.9%로 상승 중' }),
    A('10:50', 'adservice', 'prod', 'High5xxRate', { error_rate: 1.5, latency_p99_ms: 120, latency_slo_ms: 300, minutes_to_limit: 480, cause: 'bug' }, T('대시보드', false), { sample: true, summary: '광고 API 5xx 1.5%, 완만하게 유지' }),

    // ── 추가 시나리오 ──
    A('11:00', 'paymentservice', 'prod', 'High5xxRate', { error_rate: 50, latency_p99_ms: 100, latency_slo_ms: 500, minutes_to_limit: 0, maintenance: true, test: true }, T('무시', false), { severity: 'critical', summary: '[점검] 결제 장애 알람 테스트' }),
    A('11:30', 'productcatalogservice', 'prod', 'High5xxRate', { error_rate: 6.0, latency_p99_ms: 700, latency_slo_ms: 500, minutes_to_limit: 20, maintenance: true, cause: 'memory' }, T('즉시 호출', true), { severity: 'critical', summary: '점검 시간 중 상품 API 메모리 부족 (실제 장애)' }),
    A('11:40', 'currencyservice', 'prod', 'TargetMetricsMissing', { cause: 'cpu' }, T('즉시 호출', true), { summary: '환율 서비스 지표 수집 중단, CPU 100%' }),
    A('12:00', 'shippingservice', 'prod', 'HighLatencyP99', { error_rate: 0.2, latency_p99_ms: 1200, latency_slo_ms: 1000, minutes_to_limit: 90, cause: 'delay' }, T('대시보드', false), { summary: '배송비 조회 지연 (네트워크 지연)' }),
    A('12:10', 'emailservice', 'prod', 'ErrorRateRising', { error_rate: 0.3, latency_p99_ms: 200, latency_slo_ms: 1000, minutes_to_limit: 600 }, T('대시보드', false), { summary: '메일 발송 에러 소폭 증가' }),
    A('12:20', 'cartservice', 'prod', 'High5xxRate', { error_rate: 1.2, latency_p99_ms: 480, latency_slo_ms: 500, minutes_to_limit: 30, cause: 'loss' }, T('즉시 호출', true), { severity: 'critical', summary: '장바구니 5xx 증가 (패킷 손실)' }),
    A('12:24', 'cartservice', 'prod', 'High5xxRate', { error_rate: 3.0, latency_p99_ms: 650, latency_slo_ms: 500, minutes_to_limit: 18, cause: 'loss' }, T('즉시 호출', true), { severity: 'critical', summary: '장바구니 5xx 3%' }),
    A('12:27', 'cartservice', 'prod', 'HighLatencyP99', { error_rate: 5.5, latency_p99_ms: 900, latency_slo_ms: 500, minutes_to_limit: 10, cause: 'loss' }, T('즉시 호출', true), { severity: 'critical', summary: '장바구니 지연 목표 초과' }),
    A('12:31', 'cartservice', 'prod', 'High5xxRate', { error_rate: 8.0, latency_p99_ms: 1100, latency_slo_ms: 500, minutes_to_limit: 0, cause: 'loss' }, T('즉시 호출', true), { severity: 'critical', summary: '장바구니 5xx 8%' }),
    A('12:50', 'redis', 'prod', 'HighLatencyP99', { error_rate: 0.0, latency_p99_ms: 45, latency_slo_ms: 50, minutes_to_limit: 55, cause: 'memory' }, T('즉시 호출', true), { summary: '장바구니 캐시 지연 목표 근접, 메모리 증가' }),
    A('13:00', 'frontend', 'dev', 'High5xxRate', { error_rate: 20, minutes_to_limit: 0 }, T('무시', false), { summary: '개발 환경 프론트 5xx' }),
    A('13:05', 'frontend', 'dev', 'High5xxRate', { error_rate: 25, minutes_to_limit: 0 }, T('무시', false), { summary: '개발 환경 프론트 5xx' }),
    A('13:10', 'adservice', 'prod', 'High5xxRate', { error_rate: 1.1, latency_p99_ms: 150, latency_slo_ms: 300, minutes_to_limit: 70, cause: 'bug' }, T('대시보드', false), { summary: '광고 API 5xx 1.1% (경계값)' }),
    A('13:30', 'checkoutservice', 'prod', 'HighLatencyP99', { error_rate: 0.4, latency_p99_ms: 2100, latency_slo_ms: 1500, minutes_to_limit: 35, recent_deploy: true, deploy_min_ago: 5, cause: 'deploy' }, T('즉시 호출', true), { severity: 'critical', summary: '주문 지연 급증 (배포 5분 후)' }),
    A('14:00', 'recommendationservice', 'prod', 'CPUHigh', { error_rate: 0.5, latency_p99_ms: 500, latency_slo_ms: 800, minutes_to_limit: 200, cause: 'cpu' }, T('대시보드', false), { summary: '추천 서비스 CPU 85%' }),
    A('14:20', 'productcatalogservice', 'prod', 'DiskWillFillIn1h', { error_rate: 0.0, latency_p99_ms: 300, latency_slo_ms: 500, minutes_to_limit: 45, cause: 'disk' }, T('즉시 호출', true), { summary: '상품 DB 디스크 45분 뒤 가득 참' }),
    A('14:40', 'shippingservice', 'prod', 'High5xxRate', { error_rate: 2.5, latency_p99_ms: 800, latency_slo_ms: 1000, minutes_to_limit: 50, cause: 'dependency' }, T('즉시 호출', true), { severity: 'critical', summary: '외부 배송 API 오류로 5xx' }),
    A('14:46', 'shippingservice', 'prod', 'High5xxRate', { error_rate: 3.0, latency_p99_ms: 850, latency_slo_ms: 1000, minutes_to_limit: 40, cause: 'dependency' }, T('즉시 호출', true), { severity: 'critical', summary: '외부 배송 API 오류 지속' }),
    A('15:00', 'emailservice', 'prod', 'High5xxRate', { error_rate: 30, minutes_to_limit: 0, maintenance: true, test: true }, T('무시', false), { summary: '[점검] 메일 알람 테스트' }),
    A('15:20', 'currencyservice', 'prod', 'High5xxRate', { error_rate: 1.3, latency_p99_ms: 90, latency_slo_ms: 200, minutes_to_limit: 400, cause: 'bug' }, T('대시보드', false), { summary: '환율 API 5xx 1.3%, 완만' }),
  ];

  const api = { ALERTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Scenarios = api;
})(typeof window !== 'undefined' ? window : globalThis);
