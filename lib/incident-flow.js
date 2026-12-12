// 장애 처리 흐름: 알람 → 장애 기록 → Slack 알림(진입점) → 웹 상세 화면에서 결정 → 실제 조치 → 회복 확인 → 미회복이면 다음 조치 승인 요청
// Slack은 알림과 '자세히 보기에서 승인' 링크만. 결정은 웹(로그인한 온콜)에서만 받는다.
// 결정은 store.decide(비교 후 갱신)를 거치므로 여러 사람이 동시에 눌러도 먼저 누른 하나만 적용되고 조치는 한 번만 실행된다.
// 장애별 감사 로그(store.appendAudit)에 알람·Slack 전송·조회·결정·실행 명령과 결과·회복 판정을 시간순으로 추가만 한다.
// 바깥 일(Slack 전송, 조치 실행, 회복 확인)은 넣어 주는 함수로 받아서 테스트에서는 가짜로 바꾼다.
const Core = require('../core.js');
const RE2 = require('../re2.js');
const Slack = require('./slack.js');
const { STATUS } = require('./store.js');
const { nextAction } = require('../live/recovery.js');

const A = Core.ACTION_KO;
const ALLOWED = ['rollback', 'restart', 'scaleout']; // 실행할 수 있는 조치는 이 3가지뿐
const CHOICE = { approve: STATUS.APPROVED, alt: STATUS.ALT, reject: STATUS.REJECTED };
const STAGE_KO = {
  rule: 'Slack 1차 알림', ai: 'Slack 알림에 AI 원인 분석 덧붙임', decided: 'Slack 메시지를 결정 상태로 갱신',
  thread_decided: 'Slack 스레드 답글(결정)', thread_executed: 'Slack 스레드 답글(실행 완료)', thread_failed: 'Slack 스레드 답글(실행 실패)',
  thread_recovered: 'Slack 스레드 답글(회복 확인)', thread_not_recovered: 'Slack 스레드 답글(미회복, 다음 조치 승인 요청)',
};
const VIEW_GAP_MS = 10 * 60e3; // 같은 사람이 같은 장애를 10분 안에 다시 열면 조회 기록을 또 남기지 않음 (자동 새로 고침 때문)

function makeFlow({ store, slack, execute, watchRecovery, audit = () => {}, baseUrl = 'http://localhost:8787', now = Date.now }) {
  const detailUrl = (id) => `${baseUrl.replace(/\/$/, '')}/incidents/${encodeURIComponent(id)}`;
  const running = new Map(); // 장애 id → 실행 중인 조치·회복 확인 (테스트에서 기다릴 때 씀)
  const trail = (id, e) => store.appendAudit(id, e, now());

  async function slackDo(id, stage, fn) {
    const name = STAGE_KO[stage] || stage;
    try {
      const r = (await fn()) || {};
      audit(r.skipped ? 'slack_skipped' : 'slack_sent', { incident: id, stage, ...(r.skipped ? { reason: r.skipped } : {}) });
      trail(id, { type: 'slack', text: r.skipped ? `${name} 안 보냄 (${r.skipped})` : `${name} 전송` });
      return r;
    } catch (e) {
      audit('slack_failed', { incident: id, stage, error: e.message });
      trail(id, { type: 'slack', text: `${name} 실패 (${e.message})` });
      return {};
    }
  }
  const epOf = (inc) => ({ id: inc.dataset || inc.id, title: inc.title, alerts: inc.alerts });
  const mainMessage = (inc, only = false) => (inc.result && inc.aiAt
    ? Slack.aiMessage(epOf(inc), inc.result, { detailUrl: detailUrl(inc.id), decision: inc.decisions[0] || null, aiAt: inc.aiAt, only })
    : Slack.ruleMessage(epOf(inc), inc.result, { detailUrl: detailUrl(inc.id) }));

  // ── 알람 수신 쪽 ──
  // 규칙 판정이 나오면 장애 기록을 만들고 1차 알림을 보낸다
  async function onRule(ep, rule, { dataset } = {}) {
    const t = now();
    const base = `${ep.id}-${new Date(t + 9 * 3600e3).toISOString().slice(0, 19).replace(/[-:T]/g, '')}`;
    let id = base;
    for (let k = 2; store.get(id); k++) id = `${base}-${k}`; // 같은 초에 두 번 들어온 경우
    let baseMs = null;
    if (ep.hasData && ep.caseData && ep.caseData.services && ep.caseData.services.frontend) { try { baseMs = RE2.baselines(ep.caseData).base.frontend.p90_ms; } catch {} }
    const inc = store.create({
      id, createdAt: t, source: 'server', dataset: dataset || null, title: ep.title, kind: ep.kind || 'webhook',
      alerts: ep.alerts.map((a) => ({ labels: a.labels, annotations: a.annotations, startsAt: a.startsAt, firedAt: a.firedAt, bucket: a.bucket })),
      deploys: (ep.meta && ep.meta.deploys) || [], baseMs, result: rule, aiAt: null, phase: rule.verdict === '즉시 호출' ? 'investigating' : 'no_page', slack: {},
    });
    trail(id, { type: 'alert', text: `알람 ${ep.alerts.length}건 수신 · 규칙 판정 '${rule.verdict}'`, alerts: ep.alerts.length, verdict: rule.verdict });
    if (rule.verdict !== '무시') {
      const r = await slackDo(id, 'rule', () => slack.post(mainMessage(inc)));
      if (r.ts) store.update(id, (x) => { x.slack = { channel: r.channel, ts: r.ts }; });
    }
    return store.get(id);
  }
  // AI 결과(또는 실패)가 나오면 같은 메시지에 덧붙인다
  async function onAi(id, result) {
    if (result.aiSkipped) return store.get(id);
    const inc = store.update(id, (x) => {
      x.result = result; x.aiAt = now();
      x.proposal = result.action && ALLOWED.includes(result.action.type) ? { type: result.action.type, svc: result.root } : null;
      if (x.result.verdict === '즉시 호출') x.phase = x.proposal ? 'pending' : 'manual';
      else x.phase = 'no_page';
    });
    trail(id, result.aiFailed
      ? { type: 'ai', text: `AI 원인 분석 실패(${result.aiFailKind}) · 규칙 판정만 적용` }
      : { type: 'ai', text: `AI 원인 분석 완료 · 원인 ${result.root} · ${A[result.action.type]} 제안`, root: result.root, action: result.action.type });
    const msg = mainMessage(inc);
    if (!msg) return inc;
    if (inc.slack.ts) await slackDo(id, 'ai', () => slack.update(inc.slack, msg));
    else await slackDo(id, 'ai', () => slack.post(mainMessage(inc, true)));
    return inc;
  }

  // 상세 페이지 조회 (로그인한 온콜만 기록)
  const lastView = new Map();
  function viewed(id, by) {
    const k = `${id}|${by}`, t = now();
    if (lastView.has(k) && t - lastView.get(k) < VIEW_GAP_MS) return;
    lastView.set(k, t);
    trail(id, { type: 'view', by, text: `${by} 상세 화면 조회` });
  }

  // ── 결정 (웹 상세 화면, 로그인한 온콜) ──
  // d = { choice: 'approve'|'alt'|'reject', action, step, by }
  // 돌려줌: { ok: true, decision } / { ok: false, status, error, decision? }
  async function decide(id, d) {
    const inc = store.get(id);
    if (!inc) return { ok: false, status: 404, error: '없는 장애' };
    if (!inc.proposal || inc.result.verdict !== '즉시 호출') return { ok: false, status: 409, error: '승인할 조치가 없는 장애' };
    const status = CHOICE[d.choice];
    if (!status) return { ok: false, status: 400, error: '알 수 없는 결정' };
    const action = d.choice === 'reject' ? 'none' : d.choice === 'approve' ? inc.proposal.type : d.action;
    if (d.choice !== 'reject' && !ALLOWED.includes(action)) return { ok: false, status: 400, error: '허용되지 않은 조치 (롤백·재시작·스케일아웃만)' };
    if (d.choice === 'approve' && d.action && d.action !== inc.proposal.type) return { ok: false, status: 409, error: '제안이 바뀜. 화면을 새로 고친 뒤 다시 선택' };
    const step = d.step == null ? inc.step : Number(d.step);
    const by = String(d.by || '온콜').slice(0, 40);
    const r = store.decide(id, step, { status, action, by, via: '웹', at: now() });
    if (!r.ok) {
      const p = r.decision || {};
      audit('decision_rejected', { incident: id, by, reason: r.reason });
      trail(id, { type: 'decision_rejected', by, text: `${by} 결정 무시됨 (이미 처리됨: ${p.by}, ${hhmm(p.at)})` });
      return { ok: false, status: 409, error: `이미 처리됨 (${p.by}, ${p.via}, ${hhmm(p.at)})`, decision: p };
    }
    const dec = r.decision;
    audit('decision', { incident: id, step, status, action, by });
    trail(id, { type: 'decision', by, status, action, step, demo: false, text: `${by} ${status === STATUS.REJECTED ? `${A[inc.proposal.type]} 거절` : `${A[action]} ${status === STATUS.ALT ? '다른 조치로 ' : ''}승인`} (웹)` });
    const after = store.update(id, (x) => { x.phase = status === STATUS.REJECTED ? 'rejected' : 'executing'; });
    // Slack에는 상태만 알림: 첫 결정이면 원래 메시지를 '승인됨 · 누가 · 언제 · 무엇'으로 갱신, 스레드에 답글
    if (step === 0) await slackDo(id, 'decided', () => slack.update(after.slack, mainMessage(after)));
    await slackDo(id, 'thread_decided', () => slack.reply(after.slack, Slack.threadMessage(Slack.threadText.decided(dec), { detailUrl: detailUrl(id), linkText: '자세히 보기' })));
    if (status !== STATUS.REJECTED) {
      const job = runAction(id, action, after.proposal.svc).catch((e) => audit('error', { incident: id, error: e.message }));
      running.set(id, job);
    }
    return { ok: true, decision: dec };
  }

  // 조치 1번 실행 → 회복 확인 → 미회복이면 다음 조치 승인 요청
  async function runAction(id, type, svc) {
    const t = now();
    trail(id, { type: 'action_start', text: `${A[type]} 실행 시작 (${svc})`, action: type, svc });
    let res;
    try { res = await execute(type, svc); }
    catch (e) {
      const inc = store.update(id, (x) => { x.phase = 'failed'; x.actions.push({ type, svc, at: t, error: e.message }); });
      audit('action_failed', { incident: id, type, svc, error: e.message });
      trail(id, { type: 'action_result', ok: false, text: `${A[type]} 실행 실패: ${e.message}`, action: type });
      await slackDo(id, 'thread_failed', () => slack.reply(inc.slack, Slack.threadMessage(Slack.threadText.failed(type, e.message), { detailUrl: detailUrl(id), linkText: '자세히 보기' })));
      return;
    }
    let inc = store.update(id, (x) => { x.phase = 'verifying'; x.actions.push({ type, svc, at: t, result: { command: res.command, from: res.from, to: res.to, ms: res.ms } }); });
    audit('action_executed', { incident: id, type, svc, command: res.command });
    trail(id, { type: 'action_result', ok: true, action: type, command: res.command, output: res.output, ms: res.ms, text: `${A[type]} 실행 완료${res.from != null ? ` (${res.from} → ${res.to})` : ''} · 명령: ${res.command}` });
    await slackDo(id, 'thread_executed', () => slack.reply(inc.slack, Slack.threadMessage(Slack.threadText.executed(type, res))));
    if (inc.baseMs == null) {
      store.update(id, (x) => { x.phase = 'check_manually'; });
      trail(id, { type: 'recovery', text: '평소 응답 시간을 몰라 자동 회복 판정 불가 · 담당자가 직접 확인' });
      return;
    }
    // 감시기가 보내는 측정값(평소를 잰 것과 같은 방법)이 있으면 그걸로 판정
    const rec = await watchRecovery({ baseP90: inc.baseMs, live: () => (store.get(id) || {}).liveSamples || [] });
    inc = store.update(id, (x) => { x.actions[x.actions.length - 1].recovery = rec; });
    if (rec.recovered) {
      store.update(id, (x) => { x.phase = 'recovered'; x.recoveredAt = rec.passedAt; });
      audit('recovered', { incident: id, type });
      trail(id, { type: 'recovery', recovered: true, text: `회복 확인 · 응답 시간 기준(${rec.limit}ms) 이하 3분 연속` });
      await slackDo(id, 'thread_recovered', () => slack.reply(inc.slack, Slack.threadMessage(Slack.threadText.recovered(inc.baseMs), { detailUrl: detailUrl(id), linkText: '회복 그래프 보기' })));
      return;
    }
    const next = nextAction({ action: { type: inc.result.action.type }, fallback: inc.result.fallback }, inc.actions.map((a) => a.type));
    inc = store.update(id, (x) => {
      if (next) { x.step += 1; x.decision = { status: STATUS.PENDING }; x.proposal = { type: next, svc }; x.phase = 'pending'; } else x.phase = 'gave_up';
    });
    audit('not_recovered', { incident: id, type, next });
    trail(id, { type: 'recovery', recovered: false, next, text: `6분이 지나도 회복 기준 미달${next ? ` · 다음 조치(${A[next]}) 승인 요청` : ' · 담당자가 직접 확인'}` });
    await slackDo(id, 'thread_not_recovered', () => slack.reply(inc.slack, Slack.threadMessage(Slack.threadText.notRecovered(next), { detailUrl: detailUrl(id), linkText: next ? '자세히 보기에서 승인' : '자세히 보기' })));
  }

  const idle = async (id) => { while (running.get(id)) { const j = running.get(id); await j; if (running.get(id) === j) running.delete(id); } };
  return { onRule, onAi, decide, viewed, detailUrl, idle, ALLOWED };
}
const hhmm = (ms) => (ms ? new Date(ms + 9 * 3600e3).toISOString().slice(11, 16) : '-');

module.exports = { makeFlow, ALLOWED };
