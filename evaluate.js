// 비교 지표: 단순 임계값 방식 vs 에이전트
// - 호출 건수: 단순 방식은 울린 알람마다 호출, 에이전트는 사건당 '즉시 호출' 1번
// - 놓친 장애: 사용자 영향이 실제로 있었던 장애(정답 기준) 중 호출하지 않은 수
// - 담당자 정확도: 호출한 담당자가 정답 원인 서비스 담당인지
(function (root) {
  const Core = root.Core || require('./core.js');
  const owner = (s) => (Core.RUNBOOK[s] || {}).owner;

  // 정답 기준 '사용자 영향 있는 장애' (알람과 따로 원자료에서 계산 — 알람이 울린 것을 정답으로 쓰면 순환 논리라서)
  // RE2: 장애 주입 뒤 사용자 경로(frontend 응답, frontend가 직접 부르는 호출) p90이 평소 2배 이상이면서 +100ms 이상(사람이 느끼는 지연) 또는 5xx 1% 이상이 1분(2구간) 이상.
  //       판정 규칙과 달리 5분 지속·해제 기준이 없고, 민감도 분석에서 규칙 값을 바꿔도 이 정답은 고정
  // 시나리오: 설계한 정답(truth)
  function rawImpact(c) {
    const RE2 = Core.RE2 || root.RE2 || require('./re2.js');
    const { base, pre } = RE2.baselines(c), user = RE2.userPath(c);
    const runOk = (arr, f) => { let r = 0; for (let i = pre; i < c.n; i++) { r = arr[i] != null && f(arr[i]) ? r + 1 : 0; if (r >= 2) return true; } return false; };
    for (const s of user) {
      const m = c.services[s] || {}, t = (c.traces || {})[s] || {}, b = base[s] || {};
      const [arr, bl] = s === 'frontend' ? [m.p90_ms, b.p90_ms] : [t.p90_ms, b.trace_p90_ms];
      if (arr && bl && runOk(arr, (v) => v >= 2 * bl && v - bl >= 100)) return true;
      if (t.err_pct && runOk(t.err_pct, (v) => v >= 1)) return true;
    }
    return false;
  }
  function hadImpact(ep) {
    if (ep.kind === 'scenario') return !!ep.truth.incident && ep.truth.verdict === '즉시 호출';
    return rawImpact(ep.caseData);
  }

  function evaluate(episodes, results) {
    const rows = episodes.map((ep, i) => {
      const r = results[i] || {};
      const alerts = ep.alerts.length;
      const firstSvc = ep.alerts.length ? [...ep.alerts].sort((a, b) => a.bucket - b.bucket)[0].labels.service : null;
      const impact = hadImpact(ep);
      const agentPaged = r.verdict === '즉시 호출';
      return {
        id: ep.id, kind: ep.kind, title: ep.title, truthRoot: ep.truth.root, alerts, impact,
        base: { pages: alerts, paged: alerts > 0, ownerSvc: firstSvc, ownerOk: firstSvc ? owner(firstSvc) === owner(ep.truth.root) && firstSvc === ep.truth.root : null },
        agent: { pages: agentPaged ? 1 : 0, paged: agentPaged, verdict: r.verdict, ownerSvc: r.root || null, ownerOk: r.root ? r.root === ep.truth.root : null, review: !!r.review },
        expected: ep.truth.verdict || null,
      };
    });
    const sum = (f) => rows.reduce((s, x) => s + (f(x) ? (typeof f(x) === 'number' ? f(x) : 1) : 0), 0);
    const judged = rows.filter((x) => x.alerts > 0);
    const acc = (k) => { const xs = judged.filter((x) => x[k].ownerOk != null && x.kind === 'rcaeval'); return { ok: xs.filter((x) => x[k].ownerOk).length, n: xs.length }; };
    return {
      rows,
      alerts: sum((x) => x.alerts),
      base: { pages: sum((x) => x.base.pages), missed: rows.filter((x) => x.impact && !x.base.paged).length, owner: acc('base') },
      agent: { pages: sum((x) => x.agent.pages), missed: rows.filter((x) => x.impact && !x.agent.paged).length, owner: acc('agent'), review: rows.filter((x) => x.agent.review).length,
        dashboard: rows.filter((x) => x.agent.verdict === '대시보드').length, ignored: rows.filter((x) => x.agent.verdict === '무시').length },
      impactCases: rows.filter((x) => x.impact).length,
      scenarioMatch: { ok: rows.filter((x) => x.kind === 'scenario' && x.expected === x.agent.verdict).length, n: rows.filter((x) => x.kind === 'scenario').length },
    };
  }

  const api = { evaluate, hadImpact, rawImpact };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Evaluate = api;
})(typeof window !== 'undefined' ? window : globalThis);
