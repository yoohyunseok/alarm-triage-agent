// 장애 처리 흐름: 알람 → 장애 기록 → Slack 알림 → (Slack 또는 웹) 결정 → 실제 조치 → 회복 확인 → 미회복이면 다음 조치 승인 요청
// Slack과 웹은 같은 decide()를 부른다. 결정은 store.decide(비교 후 갱신)를 거치므로 먼저 누른 쪽만 적용되고 조치는 한 번만 실행된다.
// 바깥 일(Slack 전송, 조치 실행, 회복 확인)은 넣어 주는 함수로 받아서 테스트에서는 가짜로 바꾼다.
const Core = require('../core.js');
const RE2 = require('../re2.js');
const Slack = require('./slack.js');
const { STATUS } = require('./store.js');
const { nextAction } = require('../live/recovery.js');

const ALLOWED = ['rollback', 'restart', 'scaleout']; // 실행할 수 있는 조치는 이 3가지뿐
const CHOICE = { approve: STATUS.APPROVED, alt: STATUS.ALT, reject: STATUS.REJECTED };

function makeFlow({ store, slack, execute, watchRecovery, audit = () => {}, baseUrl = 'http://localhost:8787', now = Date.now }) {
  const detailUrl = (id) => `${baseUrl.replace(/\/$/, '')}/incidents/${encodeURIComponent(id)}`;
  const running = new Map(); // 장애 id → 실행 중인 조치·회복 확인 (테스트에서 기다릴 때 씀)

  async function slackDo(id, stage, fn) {
    try { const r = await fn(); audit(r && r.skipped ? 'slack_skipped' : 'slack_sent', { incident: id, stage, ...(r && r.skipped ? { reason: r.skipped } : {}) }); return r || {}; }
    catch (e) { audit('slack_failed', { incident: id, stage, error: e.message }); return {}; }
  }
  const epOf = (inc) => ({ id: inc.dataset || inc.id, title: inc.title, alerts: inc.alerts });
  const mainMessage = (inc) => (inc.result && inc.aiAt
    ? Slack.aiMessage(epOf(inc), inc.result, { detailUrl: detailUrl(inc.id), incId: inc.id, step: inc.step, decision: inc.step === 0 ? inc.decision : null, aiAt: inc.aiAt })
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
      log: [{ t, text: `알람 ${ep.alerts.length}건 수신 · 규칙 판정 '${rule.verdict}'` }],
    });
    if (rule.verdict !== '무시') {
      const r = await slackDo(id, 'rule', () => slack.post(mainMessage(inc)));
      if (r.ts) store.update(id, (x) => { x.slack = { channel: r.channel, ts: r.ts }; });
    }
    return inc;
  }
  // AI 결과(또는 실패)가 나오면 같은 메시지에 덧붙인다
  async function onAi(id, result) {
    if (result.aiSkipped) return store.get(id);
    const inc = store.update(id, (x) => {
      x.result = result; x.aiAt = now();
      x.proposal = result.action && ALLOWED.includes(result.action.type) ? { type: result.action.type, svc: result.root } : null;
      if (x.result.verdict === '즉시 호출') x.phase = x.proposal ? 'pending' : 'manual';
      else x.phase = 'no_page';
      x.log.push({ t: x.aiAt, text: result.aiFailed ? `AI 원인 분석 실패(${result.aiFailKind}) · 규칙 판정만 적용` : `AI 원인 분석 완료 · 원인 ${result.root} · ${Core.ACTION_KO[result.action.type]} 제안` });
    });
    const msg = mainMessage(inc);
    if (!msg) return inc;
    if (inc.slack.ts) await slackDo(id, 'ai', () => slack.update(inc.slack, msg));
    else await slackDo(id, 'ai', () => slack.post(msg));
    return inc;
  }

  // ── 결정 (Slack·웹 공통) ──
  // d = { choice: 'approve'|'alt'|'reject', action, step, by, via: '웹'|'Slack', responseUrl }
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
    const r = store.decide(id, step, { status, action, by: String(d.by || '온콜').slice(0, 40), via: d.via, at: now() });
    if (!r.ok) {
      const p = r.decision || {};
      audit('decision_rejected', { incident: id, via: d.via, by: d.by, reason: r.reason });
      if (d.responseUrl) await slackDo(id, 'already', () => slack.notify(d.responseUrl, `이미 처리됨 (${p.by}, ${p.via}, ${hhmm(p.at)})`));
      return { ok: false, status: 409, error: `이미 처리됨 (${p.by}, ${p.via}, ${hhmm(p.at)})`, decision: p };
    }
    const dec = r.decision;
    audit('decision', { incident: id, step, status, action, by: dec.by, via: dec.via });
    const after = store.update(id, (x) => {
      if (d.responseUrl && !x.slack.responseUrl) x.slack.responseUrl = d.responseUrl;
      x.phase = status === STATUS.REJECTED ? 'rejected' : 'executing';
      x.log.push({ t: dec.at, text: `${dec.by} ${status === STATUS.REJECTED ? '거절' : `${Core.ACTION_KO[action]} 승인`} (${dec.via})`, by: dec.by });
    });
    // Slack 반영: 버튼이 있던 메시지를 '승인됨 · 누가 · 어디서'로 바꾸고 스레드에 답글
    const ref = step === 0 ? after.slack : { ...after.slack, ts: after.slack.proposalTs || after.slack.ts };
    const fixed = step === 0 ? mainMessage(after) : Slack.threadMessage(`*${Slack.decidedText(dec)}*`, { detailUrl: detailUrl(id), linkText: '자세히 보기' });
    await slackDo(id, 'decided', () => slack.update(step === 0 ? after.slack : ref, fixed));
    await slackDo(id, 'thread_decided', () => slack.reply(after.slack, Slack.threadMessage(Slack.threadText.decided(dec))));
    if (status !== STATUS.REJECTED) {
      const job = runAction(id, action, after.proposal.svc).catch((e) => audit('error', { incident: id, error: e.message }));
      running.set(id, job);
    }
    return { ok: true, decision: dec };
  }

  // 조치 1번 실행 → 회복 확인 → 미회복이면 다음 조치 승인 요청
  async function runAction(id, type, svc) {
    const t = now();
    let res;
    try { res = await execute(type, svc); }
    catch (e) {
      const inc = store.update(id, (x) => { x.phase = 'failed'; x.actions.push({ type, svc, at: t, error: e.message }); x.log.push({ t: now(), text: `${Core.ACTION_KO[type]} 실행 실패: ${e.message}` }); });
      audit('action_failed', { incident: id, type, svc, error: e.message });
      await slackDo(id, 'thread_failed', () => slack.reply(inc.slack, Slack.threadMessage(Slack.threadText.failed(type, e.message), { detailUrl: detailUrl(id), linkText: '자세히 보기' })));
      return;
    }
    let inc = store.update(id, (x) => { x.phase = 'verifying'; x.actions.push({ type, svc, at: t, result: { command: res.command, from: res.from, to: res.to, ms: res.ms } }); x.log.push({ t: now(), text: `${Core.ACTION_KO[type]} 실행 완료${res.from != null ? ` (${res.from} → ${res.to})` : ''}` }); });
    audit('action_executed', { incident: id, type, svc, command: res.command });
    await slackDo(id, 'thread_executed', () => slack.reply(inc.slack, Slack.threadMessage(Slack.threadText.executed(type, res))));
    if (inc.baseMs == null) {
      store.update(id, (x) => { x.phase = 'check_manually'; x.log.push({ t: now(), text: '평소 응답 시간을 몰라 자동 회복 판정 불가 · 담당자가 직접 확인' }); });
      return;
    }
    const rec = await watchRecovery({ baseP90: inc.baseMs });
    inc = store.update(id, (x) => { x.actions[x.actions.length - 1].recovery = rec; });
    if (rec.recovered) {
      store.update(id, (x) => { x.phase = 'recovered'; x.recoveredAt = rec.passedAt; x.log.push({ t: rec.passedAt, text: `회복 확인 · 응답 시간 기준(${rec.limit}ms) 이하 3분 연속` }); });
      audit('recovered', { incident: id, type });
      await slackDo(id, 'thread_recovered', () => slack.reply(inc.slack, Slack.threadMessage(Slack.threadText.recovered(inc.baseMs), { detailUrl: detailUrl(id), linkText: '회복 그래프 보기' })));
      return;
    }
    const next = nextAction({ action: { type: inc.result.action.type }, fallback: inc.result.fallback }, inc.actions.map((a) => a.type));
    inc = store.update(id, (x) => {
      x.log.push({ t: now(), text: `6분이 지나도 회복 기준 미달${next ? ` · 다음 조치(${Core.ACTION_KO[next]}) 승인 요청` : ' · 담당자가 직접 확인'}` });
      if (next) { x.step += 1; x.decision = { status: STATUS.PENDING }; x.proposal = { type: next, svc }; x.phase = 'pending'; } else x.phase = 'gave_up';
    });
    audit('not_recovered', { incident: id, type, next });
    const buttons = next ? Slack.approvalButtons(id, inc.step, { action: { type: next }, root: svc }) : [];
    const r = await slackDo(id, 'thread_not_recovered', () => slack.reply(inc.slack, Slack.threadMessage(Slack.threadText.notRecovered(next), { detailUrl: detailUrl(id), linkText: '자세히 보기', buttons })));
    if (r.ts) store.update(id, (x) => { x.slack.proposalTs = r.ts; });
  }

  const idle = async (id) => { while (running.get(id)) { const j = running.get(id); await j; if (running.get(id) === j) running.delete(id); } };
  return { onRule, onAi, decide, detailUrl, idle, ALLOWED };
}
const hhmm = (ms) => (ms ? new Date(ms + 9 * 3600e3).toISOString().slice(11, 16) : '-');

module.exports = { makeFlow, ALLOWED };
