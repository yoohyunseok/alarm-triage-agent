// RCAEval RE2 사례(요약 JSON) → 모니터링 알람 생성 + 에이전트 조회 도구
(function (root) {
  // 12/8 보완: 사용자 영향은 사용자 요청 경로(frontend + frontend가 직접 부르는 서비스 호출)에서만 본다 (SRE Book 6장: 증상으로 호출, 원인은 조사용)
  const RULE = {
    latencyX: 2,          // 응답 시간 p90이 평소(장애 전 p90들의 중앙값)의 2배 이상 (민감도 분석: 2배 놓침 0, 3배 1건, 5배 4건)
    latencyAddMs: 100,    // 그리고 평소보다 100ms 이상 증가 (평소 값이 작을 때 의미 없는 알람 방지. 사람이 지연을 느끼기 시작하는 경계)
    clearX: 1.5, clearAddMs: 50, clearBuckets: 6, // 해제: 평소 1.5배와 +50ms 중 큰 값 아래로 3분 연속 (울리는 선보다 엄격 = 히스테리시스)
    errPct: 1,            // 5xx(트레이스 오류) 1% 이상, 1% 아래 3분이면 해제
    errUrgentPct: 10,     // 5xx 10% 이상이면 5분을 기다리지 않고 바로 긴급
    pageBuckets: 10,      // 사용자 영향이 5분(30초 × 10) 이어지면 긴급 → 즉시 호출
    cpuX: 3, cpuAbs: 10,  // 자원 알람: CPU가 평소의 3배 이상이고 10%p 넘게 증가
    memX: 1.5, socketX: 2,
    sustain: 2,           // 2구간(1분) 연속이면 알람
    repeatBuckets: 4,     // 계속 울리면 2분마다 다시 알림
  };
  const med = (a) => { const b = a.filter((x) => x != null).sort((x, y) => x - y); return b.length ? b[b.length >> 1] : null; };
  const iso = (sec) => new Date(sec * 1000).toISOString();

  function baselines(c) {
    const pre = Math.max(1, Math.floor((c.inject_time - c.t0) / c.bucket_s));
    const base = {};
    const all = new Set([...Object.keys(c.services), ...Object.keys(c.traces || {})]);
    for (const s of all) {
      const m = c.services[s] || {}, t = (c.traces || {})[s] || {};
      base[s] = {
        p90_ms: med((m.p90_ms || []).slice(0, pre)), trace_p90_ms: med((t.p90_ms || []).slice(0, pre)),
        cpu: med((m.cpu || []).slice(0, pre)), mem_mb: med((m.mem_mb || []).slice(0, pre)), socket: med((m.socket || []).slice(0, pre)),
      };
    }
    return { pre, base };
  }

  // 사용자 요청 경로: frontend와 frontend가 직접 부르는 서비스
  function userPath(c) {
    const direct = (c.edges || []).filter((e) => e.from === 'frontend').map((e) => e.to);
    return new Set(['frontend', ...direct]);
  }
  const latLimit = (b) => Math.max(RULE.latencyX * b, b + RULE.latencyAddMs);
  const latClear = (b) => Math.max(RULE.clearX * b, b + RULE.clearAddMs);

  // 단순 모니터링 규칙으로 알람 이벤트 생성 (Alertmanager 모양)
  // 울림: 조건 1분(2구간) 연속 → 이후 해제 기준을 3분 연속 만족할 때까지 계속 울림(2분마다 다시 알림)
  // annotations.firingBuckets = 울린 뒤 지난 구간 수 (5분 = 10구간이면 긴급 근거)
  function makeAlerts(c) {
    const { base } = baselines(c);
    const user = userPath(c);
    const out = [];
    const checks = [];
    for (const s of Object.keys(base)) {
      const m = c.services[s] || {}, t = (c.traces || {})[s] || {}, b = base[s];
      const scope = user.has(s) ? 'user' : 'internal';
      // 사용자 경로 지연: frontend는 자기 p90(사용자가 받은 응답), 나머지는 frontend 등이 부른 호출 쪽 p90(트레이스)
      const lat = s === 'frontend' || !user.has(s) ? (m.p90_ms && b.p90_ms ? [m.p90_ms, b.p90_ms] : null) : (t.p90_ms && b.trace_p90_ms ? [t.p90_ms, b.trace_p90_ms] : m.p90_ms && b.p90_ms ? [m.p90_ms, b.p90_ms] : null);
      if (lat) {
        const [arr, bl] = lat;
        checks.push([s, 'HighLatency', scope, (i) => arr[i], (v) => v >= latLimit(bl), (v) => v < latClear(bl),
          `p90 ≥ 평소 ${bl.toFixed(1)}ms의 2배이고 +100ms (${latLimit(bl).toFixed(0)}ms)`, 'ms', (v) => v / bl]);
      }
      if (t.err_pct) checks.push([s, 'HighErrorRate', scope, (i) => t.err_pct[i], (v) => v >= RULE.errPct, (v) => v < RULE.errPct, '5xx 오류율 ≥ 1%', '%', null]);
      if (m.cpu && b.cpu != null) checks.push([s, 'CPUHigh', 'resource', (i) => m.cpu[i], (v) => v >= RULE.cpuX * b.cpu && v - b.cpu >= RULE.cpuAbs, null, `CPU ≥ 평소 ${b.cpu.toFixed(1)} × 3`, '%', null]);
      if (m.mem_mb && b.mem_mb) checks.push([s, 'MemoryHigh', 'resource', (i) => m.mem_mb[i], (v) => v >= RULE.memX * b.mem_mb, null, `메모리 ≥ 평소 ${b.mem_mb.toFixed(0)}MB × 1.5`, 'MB', null]);
      if (m.socket && b.socket != null) checks.push([s, 'SocketHigh', 'resource', (i) => m.socket[i], (v) => v >= RULE.socketX * Math.max(b.socket, 1) + 5, null, `소켓 수 ≥ 평소 ${b.socket} × 2 + 5`, '개', null]);
    }
    for (const [service, alertname, scope, get, cond, clear, thr, unit, ratio] of checks) {
      let run = 0, firing = false, since = -1, calm = 0, firedBuckets = 0;
      for (let i = 0; i < c.n; i++) {
        const v = get(i), hit = v != null && cond(v);
        if (!firing) {
          run = hit ? run + 1 : 0;
          if (run === RULE.sustain) { firing = true; since = i - RULE.sustain + 1; calm = 0; firedBuckets = 0; }
        } else {
          // 자원 알람은 예전처럼 조건이 풀리면 바로 해제, 사용자 영향 알람은 해제 기준 3분 연속
          const calmNow = clear ? v != null && clear(v) : !hit;
          calm = calmNow ? calm + 1 : 0;
          firedBuckets++;
          if (calm >= (clear ? RULE.clearBuckets : 1)) { firing = false; run = 0; continue; }
        }
        if (firing && (firedBuckets === 0 || firedBuckets % RULE.repeatBuckets === 0 || firedBuckets === RULE.pageBuckets - RULE.sustain)) {
          const dur = i - since + 1; // 조건이 처음 맞은 구간부터의 길이
          out.push({
            status: 'firing',
            labels: { alertname, service, scope, env: 'prod', severity: scope === 'user' ? 'critical' : 'warning', source: 'rcaeval-re2' },
            annotations: { summary: `${service} ${alertname}: ${typeof v === 'number' ? +v.toFixed(2) : v}${unit} (${thr})`, value: v, unit, ratio: ratio && v != null ? Math.round(ratio(v) * 10) / 10 : null, firingBuckets: dur },
            startsAt: iso(c.t0 + since * c.bucket_s), firedAt: iso(c.t0 + i * c.bucket_s), bucket: i,
            caseId: c.id,
          });
        }
      }
    }
    out.sort((a, b) => a.bucket - b.bucket || a.labels.service.localeCompare(b.labels.service));
    out.forEach((a, k) => { a.id = c.id + '#' + k; });
    return out;
  }

  const api = { RULE, baselines, makeAlerts, med, userPath, latLimit, latClear };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RE2 = api;
})(typeof window !== 'undefined' ? window : globalThis);
