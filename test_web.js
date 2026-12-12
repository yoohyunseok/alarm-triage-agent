// node test_web.js — 웹사이트·승인 흐름 테스트 (Slack·조치 실행·회복 확인은 가짜. 실제로 보내거나 실행하지 않음)
// - Slack은 진입점만: 메시지에 승인 버튼 없음, Slack 버튼 요청이 와도 아무것도 실행 안 함
// - 먼저 누른 한 명만 적용: 웹에서 두 사람이 동시에 승인해도 조치는 1번만 실행
// - 감사 로그: 알람 → Slack → 조회 → 결정 → 실행 → 회복 판정 순서로 추가만 됨
// - 로그인 안 하면 실제 조치 안 됨, 비밀번호 틀리면 거부, 실패가 많으면 잠시 막음
// - 목록·상세·검증 화면 200
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Core = require('./core.js');
const Recorded = require('./recorded.js');
const { createApp, loadDataset } = require('./server.js');
const { makeStore } = require('./lib/store.js');
const { judgeWindows, watch } = require('./live/recovery.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alarm-web-'));
const SECRET = 'test-signing-secret';
const PASSWORD = 'test-pass-' + crypto.randomBytes(4).toString('hex');

// 가짜 Slack: 보낸 것을 기록만 한다
function fakeSlack() {
  const calls = [];
  let n = 0;
  return {
    calls,
    post: async (msg) => { calls.push({ kind: 'post', msg }); return { ts: String(++n), channel: 'C1' }; },
    update: async (ref, msg) => { calls.push({ kind: 'update', ref, msg }); return {}; },
    reply: async (ref, msg) => { calls.push({ kind: 'reply', ref, msg }); return { ts: String(++n) }; },
    notify: async (url, text) => { calls.push({ kind: 'notify', url, text }); return {}; },
  };
}
const textOf = (msg) => JSON.stringify(msg);

// 실험 사례 S1(배포 뒤 주문 지연) + 녹화된 AI 결과로 서버 장애 하나 만들기
async function seed(app) {
  const ds = loadDataset('S1_deploy_rollback');
  const ep = { ...Core.buildEpisode(ds.caseData, ds.scenario), hasData: true };
  const rule = Core.ruleJudge(ep);
  const inc = await app.flow.onRule(ep, rule, { dataset: 'S1_deploy_rollback' });
  const ai = { ...rule, ...Recorded.S1_deploy_rollback, mode: 'llm', verdict: '즉시 호출', owner: Core.RUNBOOK.checkoutservice.owner, elapsedMs: 1000 };
  await app.flow.onAi(inc.id, ai);
  return inc.id;
}

function signed(body, secret = SECRET) {
  const ts = Math.floor(Date.now() / 1000);
  return { 'Content-Type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': String(ts), 'x-slack-signature': 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex') };
}
const slackBody = (id, step, action_id = 'approve', type = 'rollback', user = 'lee') => 'payload=' + encodeURIComponent(JSON.stringify({ type: 'block_actions', user: { name: user }, response_url: 'https://hooks.slack.test/resp', actions: [{ action_id, value: `${id}|${step}|${type}` }] }));

async function main() {
  // 1) 저장소: 대기일 때만 결정을 받는다
  const st = makeStore(path.join(tmp, 'store.json'));
  st.create({ id: 'a', createdAt: 1 });
  assert.equal(st.decide('a', 0, { status: '승인', by: 'x', via: '웹', at: 1 }).ok, true);
  const second = st.decide('a', 0, { status: '거절', by: 'y', via: 'Slack', at: 2 });
  assert.equal(second.ok, false); assert.equal(second.decision.by, 'x', '먼저 받은 결정 유지');
  assert.equal(st.decide('a', 1, { status: '승인' }).ok, false, '지난 단계 번호도 거절');

  // 2) 회복 판정 (live/run.js와 같은 기준)
  const base = 22;
  const w = (p) => ({ p90_ms: p, err_pct: 0 });
  assert.equal(judgeWindows([w(500), w(20), w(25), w(30)], base).passed, 3, '3분 연속 기준(32ms) 이하');
  assert.equal(judgeWindows([w(20), w(40), w(20), w(20)], base).passed, null);
  assert.equal(judgeWindows([{ p90_ms: 60, err_pct: 0, surge: true }, { p90_ms: 61, err_pct: 0, surge: true }, { p90_ms: 30, err_pct: 0, surge: true }], base).passed, 2, '급증 중엔 해제 기준(72ms)');
  const fast = await watch({ baseP90: 20, sample: async () => ({ ms: 18, err: false }), minuteMs: 30, everyMs: 5 });
  assert.equal(fast.recovered, true);
  const slow = await watch({ baseP90: 20, sample: async () => ({ ms: 900, err: false }), minuteMs: 20, everyMs: 5 });
  assert.equal(slow.recovered, false);
  // 감시기가 5ms마다 보낸 것처럼 지금까지의 값을 돌려줌
  const liveOf = (v) => { const t0 = Date.now(); return () => Array.from({ length: Math.floor((Date.now() - t0) / 5) + 1 }, (_, k) => ({ at: t0 + k * 5, p90_ms: v, err_pct: 0 })); };
  // 감시기 값이 있으면 그걸로 판정 (직접 잰 값이 기준을 넘어도): 평소와 같은 방법으로 잰 값끼리 비교
  const viaWatcher = await watch({ baseP90: 20, sample: async () => ({ ms: 900, err: false }), live: liveOf(21), minuteMs: 30, everyMs: 5 });
  assert.equal(viaWatcher.recovered, true); assert.ok(viaWatcher.wins.every((w) => w.src === 'watcher'));
  const watcherSlow = await watch({ baseP90: 20, sample: async () => ({ ms: 18, err: false }), live: liveOf(900), minuteMs: 20, everyMs: 5 });
  assert.equal(watcherSlow.recovered, false, '감시기 값이 느리면 직접 잰 값이 빨라도 미회복');

  // 2-1) 실시간 장애 회복 그래프: 장애 중 값(알람)이 들어가고, 감시기 측정값이 없는 구간만 점선, ①은 첫 알람 시각, 회복 기준선
  {
    const Model = require('./web/model.js'), Pages = require('./web/pages.js');
    const t = (m) => Date.parse('2026-12-11T15:59:00Z') + m * 60e3;
    const al = (svc, m, v) => ({ labels: { scope: 'user', service: svc, alertname: 'HighLatency' }, annotations: { value: v, unit: 'ms' }, firedAt: new Date(t(m)).toISOString(), bucket: 0 });
    const inc = {
      id: 'g', createdAt: t(5), phase: 'recovered', recoveredAt: t(14), baseMs: 39, title: 'x', alerts: [al('checkoutservice', 0, 2026), al('frontend', 0.5, 2022), al('frontend', 4, 2077)],
      result: { verdict: '즉시 호출', groups: [] }, decisions: [{ status: '승인', action: 'rollback', at: t(11) }],
      actions: [{ type: 'rollback', at: t(11), recovery: { recovered: true, passedAt: t(14), wins: [{ to: t(12), p90_ms: 35 }, { to: t(13), p90_ms: 34 }, { to: t(14), p90_ms: 44 }] } }],
    };
    const c = Model.serverVM(inc).recovery.chart;
    assert.deepEqual(c.points.map((p) => p[1]), [2022, 2077, 2077, 35, 34, 44], '장애 중 frontend 값 + 조치 시점까지 이어 둔 값 + 회복 측정값');
    assert.deepEqual(c.points.map((p) => !!p[2]), [false, false, true, false, false, false], '마지막 알람~조치 구간만 점선');
    assert.equal(c.marks[0].t, t(0.5), '①은 첫 사용자 영향 알람 시각');
    assert.match(Pages.chartSvg(c), /stroke-dasharray="4 10"/);
    assert.equal(c.limitMs, 49, '회복 기준 = max(39×1.2, 39+10)');
    assert.match(Pages.chartSvg(c), /회복 기준 49ms/); assert.match(Pages.chartSvg(c), /평소 39ms/);
    // 감시기가 조치 직전까지 30초마다 넘긴 값이 있으면 점선 없이 실제 값으로 이어짐 (조치 뒤 값은 회복 확인 측정값만 씀)
    const inc2 = { ...inc, liveSamples: [5, 6, 7, 8, 9, 10, 10.5].map((m) => ({ at: t(m), p90_ms: 2020 + m, err_pct: 0 })).concat([11.5, 12, 12.5, 13, 14, 14.5].map((m) => ({ at: t(m), p90_ms: 36, err_pct: 0 }))) };
    const c2 = Model.serverVM(inc2).recovery.chart;
    assert.equal(c2.points.some((p) => p[2]), false, '빈 구간 없으면 점선 없음');
    assert.equal(c2.points.filter((p) => p[1] > 2000).length, 2 + 7, '알람 2개 + 조치 전 측정값 7개');
    assert.deepEqual(c2.points.filter((p) => p[0] > t(11)).map((p) => p[0]), [11.5, 12, 12.5, 13, 14].map(t), '조치 뒤엔 감시기 30초 값 (회복 확인 시각까지, 1분 창 값 대신. 마지막 창 끝(14분)은 감시기 값과 같은 시각이라 안 붙음)');
    assert.doesNotMatch(Pages.chartSvg(c2), /측정값 없음/);
  }

  // 3) 서버 띄우기 (가짜 Slack, 가짜 실행기, 가짜 회복 확인)
  const slack = fakeSlack();
  const executed = [];
  let recover = true;
  const app = createApp({
    stateFile: path.join(tmp, 'incidents.json'), auditFile: path.join(tmp, 'audit.jsonl'), baseUrl: 'https://oncall.example',
    slack, slackSecret: SECRET, quiet: true, plan: (type, svc) => ({ command: `fake-plan ${type} ${svc}` }), trustProxy: false,
    execute: async (type, svc) => { executed.push([type, svc]); await new Promise((r) => setTimeout(r, 20)); return { command: `fake ${type} ${svc}`, from: 'v2.14.0', to: 'v1', ms: 20 }; },
    watchRecovery: async ({ baseP90 }) => (recover ? { recovered: true, passedAt: Date.now(), limit: 32, wins: [{ to: Date.now(), p90_ms: baseP90, ok: true }] } : { recovered: false, limit: 32, wins: [{ to: Date.now(), p90_ms: 999, ok: false }] }),
    auth: require('./lib/auth.js').makeAuth({ password: PASSWORD, secret: 'x'.repeat(32) }),
  });
  await new Promise((r) => app.server.listen(0, r));
  const B = `http://127.0.0.1:${app.server.address().port}`;
  const get = (p, h = {}) => fetch(B + p, { headers: h, redirect: 'manual' });
  const post = (p, body, h = {}) => fetch(B + p, { method: 'POST', body, headers: h, redirect: 'manual' });

  try {
    const id = await seed(app);
    // Slack: 1차 알림 → 같은 메시지에 AI 결과 덧붙임, 둘 다 '자세히 보기' 링크
    const [p1, u1] = slack.calls;
    assert.equal(p1.kind, 'post'); assert.equal(u1.kind, 'update'); assert.equal(u1.ref.ts, '1', '같은 메시지 고치기');
    for (const c of [p1, u1]) assert.ok(textOf(c.msg).includes(`https://oncall.example/incidents/${id}`), '자세히 보기 링크');
    assert.ok(textOf(u1.msg).includes('AI 원인 분석 추가') && textOf(u1.msg).includes('자세히 보기에서 승인'));
    for (const c of [p1, u1]) assert.ok(!/"(approve|alt|reject)"/.test(textOf(c.msg)), 'Slack 메시지에 승인 버튼 없음');

    // 감시기 측정값: 처리 중인 장애(dataset로 찾음)에 쌓이고, 같은 시각은 한 번만, 형식이 틀리면 거부
    const sample = (b) => post('/api/live-samples', JSON.stringify(b), { 'Content-Type': 'application/json' });
    assert.equal((await sample({ dataset: 'S1_deploy_rollback', at: 1000, p90_ms: 2020, err_pct: 0 })).status, 200);
    assert.equal((await sample({ dataset: 'S1_deploy_rollback', at: 1000, p90_ms: 2021, err_pct: 0 })).status, 200);
    assert.deepEqual(app.store.get(id).liveSamples, [{ at: 1000, p90_ms: 2021, err_pct: 0 }]);
    assert.equal((await sample({ dataset: 'nope', at: 1, p90_ms: 1 })).status, 404);
    assert.equal((await sample({ dataset: 'S1_deploy_rollback' })).status, 400);

    // 화면 200
    for (const p of ['/', '/?f=rcaeval', '/?f=scenario', '/verify', `/incidents/${id}`, '/incidents/live_deploy_ai_202612080541', '/incidents/S1_deploy_rollback', '/incidents/re2ob_checkoutservice_delay_1', '/login', '/web/site.css', '/web/site.js', '/index.html']) {
      const r = await get(p);
      assert.equal(r.status, 200, p);
      const html = await r.text();
      if (p === '/') { assert.ok(html.includes('장애 목록') && html.includes('지금 처리 중') && html.includes(id), '목록에 서버 장애'); }
      if (p === '/verify') { assert.ok(html.includes('715 → 24건') && html.includes('69 → 97%'), '검증 숫자 = evaluate.js 계산값'); }
      if (p.startsWith('/incidents/live_')) { assert.ok(html.includes('데모 모드') && html.includes('22ms → 2,020ms')); }
    }
    assert.equal((await get('/incidents/nope')).status, 404);
    assert.equal((await get('/data/state/incidents.json')).status, 404, '상태 파일은 정적 제공 안 함');
    assert.equal((await get('/.env')).status, 404);

    // 로그인 안 하면 실제 조치 안 됨
    const noLogin = await post(`/api/incidents/${id}/decision`, JSON.stringify({ choice: 'approve', step: 0 }), { 'Content-Type': 'application/json' });
    assert.equal(noLogin.status, 401); assert.equal(executed.length, 0);
    assert.ok((await (await get(`/incidents/${id}`)).text()).includes('데모 모드'), '로그인 전 상세는 데모 모드');

    // 비밀번호 틀리면 거부
    const form = (name, pw) => new URLSearchParams({ name, password: pw, next: `/incidents/${id}` }).toString();
    const bad = await post('/login', form('김온콜', 'wrong'), { 'Content-Type': 'application/x-www-form-urlencoded' });
    assert.equal(bad.status, 401); assert.ok(!bad.headers.get('set-cookie'));
    const forged = await post(`/api/incidents/${id}/decision`, '{}', { 'Content-Type': 'application/json', Cookie: 'oncall=eyJuYW1lIjoieCIsImV4cCI6OTk5OTk5OTk5OTk5OX0.fake' });
    assert.equal(forged.status, 401, '위조 쿠키 거부');

    const login = async (name) => {
      const r = await post('/login', form(name, PASSWORD), { 'Content-Type': 'application/x-www-form-urlencoded' });
      assert.equal(r.status, 303); assert.ok(/HttpOnly/i.test(r.headers.get('set-cookie')));
      return r.headers.get('set-cookie').split(';')[0];
    };
    const cookie = await login('김온콜');
    const cookie2 = await login('박온콜');
    const viewsBefore = app.store.auditOf(id).filter((e) => e.type === 'view').length;
    assert.equal(viewsBefore, 0, '로그인 안 한 조회는 기록 안 함');
    const detailHtml = await (await get(`/incidents/${id}`, { Cookie: cookie })).text();
    assert.ok(detailHtml.includes('실제 조치 실행'), '로그인하면 실제 모드');
    // 승인 전 확인: 영향·근거·위험·권한 + 실행될 명령
    for (const k of ['승인 전 확인', '<dt>영향</dt>', '<dt>근거</dt>', '<dt>위험</dt>', '<dt>권한</dt>', '김온콜 · 온콜 로그인 · 실제 조치 실행', 'fake-plan rollback checkoutservice', '진행 기록 (감사 로그)']) assert.ok(detailHtml.includes(k), k);
    await get(`/incidents/${id}`, { Cookie: cookie }); // 10분 안에 다시 열면 조회 기록은 1번만
    assert.equal(app.store.auditOf(id).filter((e) => e.type === 'view').length, 1);

    // Slack 서명이 틀리면 거부
    assert.equal((await post('/slack/actions', slackBody(id, 0), signed(slackBody(id, 0), 'wrong-secret'))).status, 401);

    // Slack 버튼 요청(예전 메시지 등)이 와도 아무것도 실행하지 않고 '자세히 보기'로 안내만
    const sb = slackBody(id, 0);
    assert.equal((await post('/slack/actions', sb, signed(sb))).status, 200);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(executed.length, 0, 'Slack 요청으로는 실행 안 함');
    assert.equal(app.store.get(id).decision.status, '대기', 'Slack 요청으로는 결정도 안 바뀜');
    assert.ok(slack.calls.some((c) => c.kind === 'notify' && c.text.includes('Slack에서는 조치를 승인하지 않음') && c.text.includes(`/incidents/${id}`)));
    assert.ok(app.store.auditOf(id).some((e) => e.type === 'slack_ignored' && e.by === 'lee'));

    // 먼저 누른 한 명만 적용: 웹에서 두 사람이 동시에 승인
    const auditBefore = app.store.auditOf(id);
    const dec = (c) => post(`/api/incidents/${id}/decision`, JSON.stringify({ choice: 'approve', action: 'rollback', step: 0 }), { 'Content-Type': 'application/json', Cookie: c });
    const [ra, rb] = await Promise.all([dec(cookie), dec(cookie2)]);
    assert.deepEqual([ra.status, rb.status].sort(), [200, 409], '한 명만 성공, 다른 한 명은 이미 처리됨');
    await app.flow.idle(id);
    assert.equal(executed.length, 1, '조치는 1번만 실행'); assert.deepEqual(executed[0], ['rollback', 'checkoutservice']);
    const inc = app.store.get(id);
    assert.equal(inc.decisions.length, 1); assert.equal(inc.decision.via, '웹');
    const doneHtml = await (await get(`/incidents/${id}`, { Cookie: cookie })).text();
    assert.ok(doneHtml.includes(`<dt>실행 명령</dt><dd><code>${inc.actions[0].result.command}</code>`), '실행 뒤에는 실제 실행한 명령을 보여줌');
    const by = inc.decision.by;
    assert.ok((await (ra.status === 409 ? ra : rb).json()).error.startsWith(`이미 처리됨 (${by}, 웹`));
    // Slack에는 상태만: 원래 메시지를 '승인됨 · 누가 · 언제 · 무엇'으로 고침 (버튼 없음)
    const upd = slack.calls.filter((c) => c.kind === 'update').pop();
    assert.ok(new RegExp(`승인됨 · ${by} · \\d\\d:\\d\\d · 롤백 실행`).test(textOf(upd.msg)), textOf(upd.msg));
    assert.ok(!/"(approve|alt|reject)"/.test(textOf(upd.msg)));
    // 스레드 답글: 승인, 실행, 회복 확인(상세 링크)
    const replies = slack.calls.filter((c) => c.kind === 'reply').map((c) => textOf(c.msg));
    assert.ok(replies.some((t) => new RegExp(`승인됨 · ${by} · \\d\\d:\\d\\d · 롤백 실행`).test(t)));
    assert.ok(replies.some((t) => t.includes('롤백 실행 완료 (v2.14.0 → v1). 3분간 회복 여부 확인 중')));
    assert.ok(replies.some((t) => t.includes('회복 확인') && t.includes(`/incidents/${id}`)));
    assert.ok(replies.every((t) => !/"(approve|alt|reject)"/.test(t)), '스레드 답글에도 승인 버튼 없음');
    assert.equal(inc.phase, 'recovered');
    // 늦게 누른 것 다시 → 409, 실행 없음
    const late = await post(`/api/incidents/${id}/decision`, JSON.stringify({ choice: 'reject', step: 0 }), { 'Content-Type': 'application/json', Cookie: cookie });
    assert.equal(late.status, 409); assert.equal(executed.length, 1);
    const page = await (await get(`/incidents/${id}`)).text();
    assert.ok(page.includes(`${by} 롤백 승인 (웹)`), '상세 페이지에 결정 반영');

    // 감사 로그: 추가만 되고(앞부분 그대로), 시간 순서 = 알람 → Slack → AI → 조회 → 결정 → 실행 → 회복 판정
    const trail = app.store.auditOf(id);
    assert.deepEqual(trail.slice(0, auditBefore.length), auditBefore, '이전 기록은 바뀌지 않음');
    const at = (pred) => trail.findIndex(pred);
    const order = [
      at((e) => e.type === 'alert'), at((e) => e.type === 'slack' && e.text.includes('1차 알림 전송')), at((e) => e.type === 'ai'),
      at((e) => e.type === 'view' && e.by === '김온콜'), at((e) => e.type === 'decision' && e.by === by && e.demo === false && e.action === 'rollback'),
      at((e) => e.type === 'action_result' && e.ok && e.command === 'fake rollback checkoutservice'), at((e) => e.type === 'recovery' && e.recovered === true),
    ];
    assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
    assert.deepEqual([...order].sort((x, y) => x - y), order, '시간순');
    assert.ok(trail.some((e) => e.type === 'decision_rejected'), '늦게 누른 사람도 기록');
    assert.ok(trail.every((e, i) => i === 0 || e.at >= trail[i - 1].at));
    assert.ok(page.includes('진행 기록 (감사 로그)') && page.includes('롤백 실행 완료'), '상세의 진행 기록 = 감사 로그');

    // 미회복 → 다음 조치 승인 요청 (2번째 단계), 허용 안 된 조치는 거절
    recover = false;
    const id2 = await seed(app);
    const r2 = await post(`/api/incidents/${id2}/decision`, JSON.stringify({ choice: 'alt', action: 'scaleout', step: 0 }), { 'Content-Type': 'application/json', Cookie: cookie });
    assert.equal(r2.status, 200); await app.flow.idle(id2);
    let inc2 = app.store.get(id2);
    assert.equal(inc2.step, 1); assert.equal(inc2.phase, 'pending'); assert.equal(inc2.proposal.type, 'rollback', 'AI 제안(롤백)을 다음 조치로');
    const nextReply = slack.calls.filter((c) => c.kind === 'reply').map((c) => textOf(c.msg)).pop();
    assert.ok(nextReply.includes('자세히 보기에서 승인') && nextReply.includes(`/incidents/${id2}`) && !nextReply.includes('|1|'), '스레드에는 다음 조치 링크만');
    const evil = await post(`/api/incidents/${id2}/decision`, JSON.stringify({ choice: 'alt', action: 'delete_db', step: 1 }), { 'Content-Type': 'application/json', Cookie: cookie });
    assert.equal(evil.status, 400); assert.equal(executed.length, 2);
    const old = await post(`/api/incidents/${id2}/decision`, JSON.stringify({ choice: 'approve', step: 0 }), { 'Content-Type': 'application/json', Cookie: cookie });
    assert.equal(old.status, 409, '지난 단계 버튼은 무효');

    // 로그인 실패가 많으면 막음 (같은 IP 10분에 5번)
    for (let i = 0; i < 5; i++) await post('/login', form('x', 'nope'), { 'Content-Type': 'application/x-www-form-urlencoded' });
    assert.equal((await post('/login', form('x', PASSWORD), { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 429, '맞는 비밀번호도 잠시 막힘');
    // 프록시 뒤(TRUST_PROXY=1)에서는 X-Forwarded-For 첫 주소로 사람을 구분 (안 켜면 이 헤더는 무시)
    const px = createApp({ stateFile: path.join(tmp, 'px.json'), auditFile: path.join(tmp, 'px.jsonl'), slack: fakeSlack(), quiet: true, trustProxy: true, auth: require('./lib/auth.js').makeAuth({ password: PASSWORD, secret: 'y'.repeat(32) }) });
    await new Promise((r) => px.server.listen(0, r));
    const PX = `http://127.0.0.1:${px.server.address().port}`;
    const pxLogin = (pw, ip) => fetch(PX + '/login', { method: 'POST', body: form('x', pw), redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': `${ip}, 10.0.0.1` } });
    try {
      for (let i = 0; i < 5; i++) await pxLogin('nope', '203.0.113.1');
      assert.equal((await pxLogin(PASSWORD, '203.0.113.1')).status, 429, '같은 사람은 막힘');
      assert.equal((await pxLogin(PASSWORD, '203.0.113.2')).status, 303, '다른 사람은 로그인 가능');
    } finally { px.server.close(); }
    console.log('웹 테스트 통과');
  } finally {
    app.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
