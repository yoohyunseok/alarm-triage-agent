// 판정 파이프라인: 규칙 전처리(묶기·무시) → 체크리스트(LLM 또는 규칙) → 규칙 안전장치
(function (root) {
  const E = root.Engine || (typeof require !== 'undefined' ? require('./engine.js') : null);
  const T = root.Tools || (typeof require !== 'undefined' ? require('./tools.js') : null);
  const RANK = { '무시': 0, '대시보드': 1, '즉시 호출': 2 };

  // 규칙 전처리 + 규칙 판정(비교 기준·안전장치용)
  function analyze(group) {
    const rule = E.judgeGroup(group);
    return { rule, pre: rule.steps.slice(0, 2), ignored: rule.verdict === '무시' };
  }

  function base(group, a, mode) {
    return {
      groupId: group.id, service: group.service, env: group.env, count: group.alerts.length,
      alertIds: group.alerts.map((x) => x.id), mode, pre: a.pre, calls: [], ruleVerdict: a.rule.verdict,
    };
  }

  function ignoredResult(group, a) {
    return { ...base(group, a, 'rule'), verdict: '무시', checklist: null, owner: null, actionLine: null,
      summary: a.rule.summary, confirm: '확인 불필요', review: false };
  }

  // 규칙 안전장치: 규칙상 즉시 호출인데 LLM이 낮추면 낮추지 않고 사람 검토로
  function applySafety(ruleVerdict, llmVerdict) {
    if (RANK[ruleVerdict] > RANK[llmVerdict])
      return { verdict: ruleVerdict, review: true, reviewReason: `LLM은 '${llmVerdict}'로 판단했지만 규칙상 '${ruleVerdict}' 조건이라 낮추지 않고 사람 검토로 넘김` };
    if (RANK[ruleVerdict] < RANK[llmVerdict])
      return { verdict: llmVerdict, review: true, reviewReason: `규칙은 '${ruleVerdict}'지만 LLM이 조회 근거로 '${llmVerdict}'로 올림. 온콜이 승인 시 확인` };
    return { verdict: llmVerdict, review: false, reviewReason: '규칙 판정과 일치' };
  }

  function finish(out) {
    out.confirm = out.verdict === '즉시 호출' ? '온콜 실시간 승인' : '근무 시간 확인';
    return out;
  }

  // LLM 없이: 같은 도구를 순서대로 조회하고 규칙으로 체크리스트를 채움
  function ruleTrace(ALERTS, group) {
    const a = analyze(group);
    if (a.ignored) return ignoredResult(group, a);
    const tools = T.makeTools(ALERTS, group);
    const calls = [
      ['get_metrics', { service: group.service }],
      ['get_recent_deploys', { service: group.service }],
      ['get_related_alerts', { minutes: 15 }],
      ['get_runbook', { service: group.service }],
    ].map(([name, input]) => ({ name, input, output: tools[name](input) }));
    const s = Object.fromEntries(a.rule.steps.map((x) => [x.key, x]));
    const kind = a.rule.actionKind;
    return finish({
      ...base(group, a, 'rule'), calls,
      checklist: {
        user_impact: { present: s.impact.state === 'hit', evidence: s.impact.text, borderline: !!s.impact.borderline },
        urgency: { present: s.urgency.state === 'hit', evidence: s.urgency.text, borderline: !!s.urgency.borderline },
        actionability: { present: true, action_type: kind, evidence: s.action.text },
      },
      llmVerdict: null, verdict: a.rule.verdict, review: false, reviewReason: 'LLM 미연결: 규칙으로 판정',
      owner: a.rule.owner, actionLine: a.rule.actionLine, summary: a.rule.summary,
    });
  }

  function fromLLM(group, a, calls, j) {
    const s = applySafety(a.rule.verdict, j.verdict);
    return finish({
      ...base(group, a, 'llm'), calls,
      checklist: { user_impact: j.user_impact, urgency: j.urgency, actionability: j.actionability },
      llmVerdict: j.verdict, verdict: s.verdict, review: s.review, reviewReason: s.reviewReason,
      owner: j.owner || a.rule.owner, actionLine: j.action_line, summary: j.summary,
    });
  }

  const api = { analyze, ignoredResult, ruleTrace, fromLLM, applySafety };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Pipeline = api;
})(typeof window !== 'undefined' ? window : globalThis);
