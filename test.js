// node test.js — 키 없이 도는 테스트: 규칙, 도구, 모의 실행, LLM 루프(가짜 클라이언트), 비교 지표
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Core = require('./core.js');
const { evaluate } = require('./evaluate.js');
const { investigate } = require('./lib/agent.js');

const dir = path.join(__dirname, 'data', 'cases');
const cases = Object.fromEntries(fs.readdirSync(dir).filter((f) => f.startsWith('re2ob')).map((f) => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(dir, f)))]));
const scen = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'scenarios.json')));
const episodes = [...Object.values(cases).map((c) => Core.buildEpisode(c)), ...scen.map((s) => Core.buildEpisode(cases[s.base], s))];
console.log(`사례 ${Object.keys(cases).length}건 + 시나리오 ${scen.length}건, 알람 ${episodes.reduce((s, e) => s + e.alerts.length, 0)}건`);

// 규칙
const byId = Object.fromEntries(episodes.map((e) => [e.id, e]));
const rj = (id) => Core.ruleJudge(byId[id]);
assert.equal(rj('S2_dev_env').verdict, '무시');
assert.equal(rj('S3_maint_test').verdict, '무시');
assert.equal(rj('S4_maint_real').verdict, '즉시 호출', '점검 중 실제 장애는 판정');
assert.equal(rj('S5_missing_metrics').verdict, '즉시 호출', '데이터 없음은 영향 있음');
assert.equal(rj('S6_resource_only').verdict, '대시보드');
assert.equal(rj('re2ob_checkoutservice_cpu_1').verdict, '대시보드');
const g = Core.groupAlerts(byId['re2ob_checkoutservice_cpu_1'].alerts);
assert.equal(g.length, 1); assert.equal(g[0].alerts.length, 6, '10분 내 반복 6건을 하나로');
assert.equal(Core.applyFloor('즉시 호출', '대시보드').verdict, '즉시 호출');
assert.equal(Core.applyFloor('즉시 호출', '대시보드').review, true);

// 도구
const ep = byId['re2ob_currencyservice_delay_1'];
const tools = Core.makeTools(ep, Core.groupAlerts(ep.alerts));
const tc = tools.get_trace_calls({ service: 'checkoutservice' });
assert.ok(Array.isArray(tc.calls) && tc.calls.some((c) => c.direction.includes('currencyservice')));
assert.throws(() => tools.get_metrics({ service: 'nope' }));
assert.equal(Core.makeTools(byId.S1_deploy_rollback, []).get_deploy_history({ service: 'checkoutservice' }).deploys_last_24h.length, 1);
assert.ok(typeof Core.makeTools(byId.S5_missing_metrics, []).get_metrics({ service: 'recommendationservice' }).note === 'string');
assert.ok(Core.makeTools(byId.S7_traffic, []).get_metrics({ service: 'frontend' }).requests_per_s[1] > 2 * Core.makeTools(byId.S7_traffic, []).get_metrics({ service: 'frontend' }).requests_per_s[0]);

// 모의 실행
const jr = { root: 'currencyservice', groups: Core.groupAlerts(ep.alerts) };
assert.equal(Core.simulate(ep, jr, 'restart').ok, true);
assert.equal(Core.simulate(ep, jr, 'rollback').ok, false);
assert.equal(Core.simulate(ep, { ...jr, root: 'checkoutservice' }, 'restart').ok, false, '엉뚱한 서비스 재시작은 회복 안 됨');
assert.equal(Core.simulate(byId.S1_deploy_rollback, { root: 'checkoutservice', groups: Core.groupAlerts(byId.S1_deploy_rollback.alerts) }, 'rollback').ok, true);


// 12/8 보완 기준: 2배+100ms, 5분 지속 호출, 해제 기준(히스테리시스), 내부 서비스는 사용자 영향 아님
const RE2 = require('./re2.js');
function synth(front, inner) {
  const n = front.length;
  return { id: 'synth', t0: 0, bucket_s: 30, n, inject_time: 10 * 30, label: { service: 'frontend', fault: 'x' },
    services: { frontend: { p90_ms: front }, emailservice: { p90_ms: inner || Array(n).fill(5) } }, traces: {}, edges: [], logs: {} };
}
const flat = Array(10).fill(25);
const synthEp = (c) => Core.buildEpisode(c);
// 순간 급증(1.5분) → 알람은 울리지만 호출 아님
let sc1 = synth([...flat, 200, 200, 200, ...Array(17).fill(25)]);
assert.ok(RE2.makeAlerts(sc1).some((a) => a.labels.scope === 'user'), '200ms(평소 25ms)는 울림');
assert.equal(Core.ruleJudge(synthEp(sc1)).verdict, '대시보드', '5분 미만이면 호출 안 함');
// 6분 지속 → 호출
let sc2 = synth([...flat, ...Array(12).fill(200), ...Array(8).fill(25)]);
assert.equal(Core.ruleJudge(synthEp(sc2)).verdict, '즉시 호출', '5분 이상이면 호출');
// 평소 25ms → 110ms: 2배는 넘지만 +100ms 미달 → 안 울림
assert.equal(RE2.makeAlerts(synth([...flat, ...Array(12).fill(110), ...Array(8).fill(25)])).length, 0, '+100ms 하한');
// 내부 서비스 5ms → 15ms(3배)는 사용자 영향 아님, 알람도 없음
assert.equal(RE2.makeAlerts(synth([...Array(30).fill(25)], [...Array(10).fill(5), ...Array(20).fill(15)])).length, 0, '작은 내부 지연은 무시');
// 히스테리시스: 200ms 뒤 100ms(해제선 75ms 위)면 계속 울림 → 5분 넘으면 호출
let sc3 = synth([...flat, 200, 200, 200, ...Array(10).fill(100), ...Array(7).fill(25)]);
assert.equal(Core.ruleJudge(synthEp(sc3)).verdict, '즉시 호출', '해제선 위에 머물면 알람 유지');

// 규칙 모드 전체 비교
const ruleRes = episodes.map((e) => Core.ruleJudge(e));
const ev = evaluate(episodes, ruleRes);
console.log(`[규칙 모드] 알람 ${ev.alerts} | 단순 임계값: 호출 ${ev.base.pages}, 놓침 ${ev.base.missed}, 담당자 ${ev.base.owner.ok}/${ev.base.owner.n}`);
console.log(`            규칙 판정  : 호출 ${ev.agent.pages}, 놓침 ${ev.agent.missed}, 담당자 ${ev.agent.owner.ok}/${ev.agent.owner.n}, 대시보드 ${ev.agent.dashboard}, 무시 ${ev.agent.ignored}, 시나리오 일치 ${ev.scenarioMatch.ok}/${ev.scenarioMatch.n}`);

// LLM 루프 (가짜 클라이언트)
function fake(root, verdict) {
  let n = 0;
  return { beta: { messages: { create: async (req) => {
    n++;
    if (n === 1) return { stop_reason: 'tool_use', model: 'fake', content: [
      { type: 'tool_use', id: 'a', name: 'list_alerts', input: {} },
      { type: 'tool_use', id: 'b', name: 'get_trace_calls', input: { service: 'checkoutservice' } }] };
    const last = req.messages[req.messages.length - 1];
    assert.equal(last.content.length, 2, '도구 결과를 한 메시지로');
    return { stop_reason: 'tool_use', model: 'fake', content: [{ type: 'tool_use', id: 'c', name: 'submit_judgment', input: {
      root_cause_service: root, root_cause_evidence: 'x', user_impact: { present: true, evidence: 'x' }, urgency: { present: true, evidence: 'x' }, actionability: { present: true, evidence: 'x' },
      verdict, action: { type: 'restart', reason: 'x', expected_effect: 'x' }, fallback_action: 'scaleout', summary: 's' } }] };
  } } } };
}
(async () => {
  const r1 = await investigate(ep, { client: fake('currencyservice', '즉시 호출') });
  assert.equal(r1.root, 'currencyservice'); assert.equal(r1.owner, '플랫폼팀 온콜'); assert.equal(r1.calls.length, 2); assert.equal(r1.review, false);
  const r2 = await investigate(ep, { client: fake('currencyservice', '대시보드') });
  assert.equal(r2.verdict, '즉시 호출', '하한선: 못 낮춤'); assert.equal(r2.review, true);
  const r3 = await investigate(byId.S2_dev_env, { client: { beta: { messages: { create: () => { throw new Error('호출되면 안 됨'); } } } } });
  assert.equal(r3.verdict, '무시');

  // AI 실패 대비: AI가 오류·느림이어도 규칙 판정이 그대로 나옴
  const { triage } = require('./lib/agent.js');
  const s1 = byId.S1_deploy_rollback, floor1 = Core.ruleJudge(s1).verdict;
  let ruleFirst = null;
  const f1 = await triage(s1, { makeClient: () => { throw new Error('AI 서버 연결 실패'); }, onRule: (r) => { ruleFirst = r.verdict; } });
  assert.equal(ruleFirst, floor1, '규칙 판정이 AI보다 먼저 나감');
  assert.equal(f1.aiFailed, true); assert.equal(f1.verdict, floor1); assert.equal(f1.aiFailKind, 'AI 서버 연결 실패'); assert.ok(f1.owner);
  const hang = { beta: { messages: { create: () => new Promise(() => {}) } } }; // 영원히 답이 없는 AI
  const t0 = Date.now();
  const f2 = await triage(s1, { client: hang, timeoutMs: 300 });
  assert.equal(f2.aiFailed, true); assert.equal(f2.aiFailKind, '시간 초과'); assert.equal(f2.verdict, floor1); assert.ok(Date.now() - t0 < 2000, '시간 제한에서 바로 멈춤');
  const f3 = await triage(s1, { client: { beta: { messages: { create: async () => { throw new Error('모든 Gemini 모델의 무료 일일 한도 소진'); } } } } });
  assert.equal(f3.aiFailKind, '무료 한도 초과'); assert.equal(f3.verdict, floor1);
  const ok1 = await triage(ep, { client: fake('currencyservice', '즉시 호출') });
  assert.equal(ok1.aiFailed, undefined); assert.ok(ok1.elapsedMs >= 0, '조사 시간 기록');
  const evFail = evaluate(episodes, episodes.map((e) => Core.ruleJudge(e)));
  assert.equal(evFail.agent.missed, 0, 'AI가 전부 실패해도 놓친 장애 0');

  // Alertmanager 웹훅: 보내고 받으면 같은 판정 (38건 전부)
  const AM = require('./lib/alertmanager.js');
  const loadDataset = (id) => { const sc = scen.find((x) => x.id === id); return { caseData: cases[sc ? sc.base : id], scenario: sc || null }; };
  for (const e of episodes) {
    const hook = JSON.parse(JSON.stringify(AM.toWebhook(e.alerts, { dataset: e.id })));
    assert.equal(hook.version, '4'); assert.ok(hook.alerts.every((a) => typeof a.labels.alertname === 'string' && a.endsAt));
    const { episode } = AM.episodeFromWebhook(hook, { loadDataset });
    if (!e.alerts.length) continue;
    const a1 = Core.ruleJudge(e), a2 = Core.ruleJudge(episode);
    assert.equal(a2.verdict, a1.verdict, e.id + ' 웹훅 판정'); assert.equal(a2.owner, a1.owner, e.id + ' 웹훅 담당');
  }
  // 회사 라벨이 달라도(job) 받기, 형식 오류는 이유와 함께 거절
  const ext = AM.fromWebhook({ alerts: [{ status: 'firing', labels: { alertname: 'HighLatency', job: 'checkout', scope: 'user' }, annotations: { summary: 'p90 2s' }, startsAt: new Date(Date.now() - 6 * 60e3).toISOString() }] });
  assert.equal(ext.alerts[0].labels.service, 'checkout'); assert.equal(ext.alerts[0].labels.env, 'prod'); assert.ok(ext.alerts[0].annotations.firingBuckets >= 11, '시작 시각으로 지속 시간 계산');
  assert.throws(() => AM.fromWebhook({ foo: 1 }), /alerts/);
  assert.throws(() => AM.fromWebhook({ alerts: [{ labels: { service: 'x' } }] }), /alertname/);

  // Slack 메시지: 1차(규칙) / 2차(AI 결과 + '자세히 보기에서 승인' 링크) / 실패 안내. Slack에는 승인 버튼이 없음
  const Slack = require('./lib/slack.js');
  const m1 = Slack.ruleMessage(s1, Core.ruleJudge(s1));
  assert.ok(m1.text.includes('즉시 호출') && m1.blocks.length >= 2);
  const m2 = Slack.aiMessage(s1, { ...r1, verdict: '즉시 호출' }, { detailUrl: 'https://demo.example/incidents/x1' });
  const btnsOf = (m) => m.blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements);
  const btns = btnsOf(m2);
  assert.deepEqual(btns.map((b) => b.action_id), ['open_detail'], 'Slack에는 자세히 보기 링크만');
  assert.equal(btns[0].url, 'https://demo.example/incidents/x1');
  assert.ok(/자세히 보기/.test(btns[0].text.text));
  for (const m of [m1, m2, Slack.aiMessage(s1, f1, { detailUrl: 'https://demo.example/incidents/x1' })]) {
    assert.ok(btnsOf(m).every((b) => b.url && !['approve', 'alt', 'reject'].includes(b.action_id) && b.type === 'button'), '승인·다른 조치·거절 버튼 없음');
    assert.ok(!m.blocks.some((b) => b.type === 'actions' && b.elements.some((e) => e.type === 'static_select')), '조치 고르기 메뉴 없음');
  }
  // 새 메시지로 보낼 때(웹훅)는 1차 내용 없이 AI 분석만
  for (const r of [{ ...r1, verdict: '즉시 호출' }, f1]) { const t = JSON.stringify(Slack.aiMessage(s1, r, { only: true }).blocks); assert.ok(t.includes('AI 원인 분석') && !t.includes('장애 1건으로 묶음') && !t.includes('divider')); }
  assert.ok(Slack.aiMessage(s1, f1).text.includes('AI 조사 실패, 규칙 판정만 적용'));
  console.log('모든 테스트 통과');
})().catch((e) => { console.error(e); process.exit(1); });
