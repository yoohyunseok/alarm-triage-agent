// node test.js  — 판정 엔진 테스트 + 단순 임계값 방식 비교
const assert = require('assert');
const E = require('./engine.js');
const { ALERTS } = require('./scenarios.js');

const r = E.run(ALERTS);
let fail = 0;
for (const g of r.groups) {
  const want = g.alerts[0].truth.verdict;
  const ok = want === g.verdict;
  if (!ok) fail++;
  console.log(`${ok ? '✓' : '✗'} ${g.id} ${g.service.padEnd(22)} ${g.env} 알람${g.alerts.length}건  판정=${g.verdict}  정답=${want}`);
}
const s = r.stats;
console.log(`\n알람 ${s.alerts}건 → 묶음 ${s.groups}건, 실제 장애 ${s.incidents}건`);
console.log(`단순 임계값: 호출 ${s.base.pages}회, 놓친 장애 ${s.base.missed}건`);
console.log(`에이전트   : 호출 ${s.agent.pages}회, 놓친 장애 ${s.agent.missed}건`);
console.log(`설계 의도 일치: ${s.agree}/${s.labeled}`);

// 규칙 단위 테스트
const g1 = (vals, env = 'prod') => E.judgeGroup({ id: 'T', service: 'frontend', env, alerts: [{ values: vals }] }).verdict;
assert.equal(g1({ error_rate: 5, minutes_to_limit: 10 }), '즉시 호출');
assert.equal(g1({ error_rate: 5, minutes_to_limit: 10 }, 'dev'), '무시');
assert.equal(g1({ error_rate: 0.85, minutes_to_limit: 70 }), '즉시 호출', '±20% 경계는 있음');
assert.equal(g1({ error_rate: 0.7, minutes_to_limit: 10 }), '대시보드');
assert.equal(g1({ error_rate: 5, minutes_to_limit: 80 }), '대시보드');
assert.equal(g1({}), '즉시 호출', '데이터 없음은 보수적');
assert.equal(g1({ error_rate: 5, minutes_to_limit: 10, maintenance: true }), '즉시 호출', '점검 중 실제 알람은 판정');
assert.equal(g1({ error_rate: 5, minutes_to_limit: 10, maintenance: true, test: true }), '무시');
const grouped = E.groupAlerts(ALERTS.filter((a) => a.labels.service === 'checkoutservice'));
assert.equal(grouped[0].alerts.length, 3, '10분 내 반복 3건 묶음');
console.log(`\n규칙 단위 테스트 통과. 시나리오 불일치 ${fail}건(의도된 한계 사례 포함)`);

// ── LLM 루프 + 안전장치 테스트 (가짜 클라이언트, 키 없이) ──
const { judgeWithLLM } = require('./lib/agent.js');
const Pipeline = require('./pipeline.js');
function fakeClient(verdict) {
  let n = 0;
  return { beta: { messages: { create: async (req) => {
    n++;
    if (n === 1) return { stop_reason: 'tool_use', model: 'fake', content: [
      { type: 'tool_use', id: 't1', name: 'get_metrics', input: { service: 'checkoutservice' } },
      { type: 'tool_use', id: 't2', name: 'get_recent_deploys', input: { service: 'checkoutservice' } }] };
    if (n === 2) {
      const last = req.messages[req.messages.length - 1];
      assert.equal(last.content.length, 2, '도구 결과 2개를 한 메시지로');
      return { stop_reason: 'tool_use', model: 'fake', content: [{ type: 'tool_use', id: 't3', name: 'submit_judgment', input: {
        user_impact: { present: true, evidence: 'get_metrics 5xx 4.2%' }, urgency: { present: verdict === '즉시 호출', evidence: '12분' },
        actionability: { present: true, action_type: 'rollback', evidence: '19분 전 배포' }, verdict, owner: '주문·결제팀 온콜', action_line: '롤백', summary: 's' } }] };
    }
  } } } };
}
(async () => {
  const g = E.groupAlerts(ALERTS)[0];
  const ok = await judgeWithLLM(ALERTS, g, { client: fakeClient('즉시 호출') });
  assert.equal(ok.verdict, '즉시 호출'); assert.equal(ok.review, false); assert.equal(ok.calls.length, 2);
  assert.equal(ok.calls[0].output.error_rate_5xx_pct, 4.2);
  const low = await judgeWithLLM(ALERTS, g, { client: fakeClient('대시보드') });
  assert.equal(low.verdict, '즉시 호출', '규칙상 즉시 호출이면 LLM이 낮춰도 유지'); assert.equal(low.review, true);
  const ign = E.groupAlerts(ALERTS).find((x) => x.env === 'dev');
  const r = await judgeWithLLM(ALERTS, ign, { client: { beta: { messages: { create: () => { throw new Error('호출되면 안 됨'); } } } } });
  assert.equal(r.verdict, '무시');
  for (const grp of E.groupAlerts(ALERTS)) assert.equal(Pipeline.ruleTrace(ALERTS, grp).verdict, E.judgeGroup(grp).verdict);
  console.log('LLM 루프·안전장치·규칙 모드 테스트 통과');
})().catch((e) => { console.error(e); process.exit(1); });
