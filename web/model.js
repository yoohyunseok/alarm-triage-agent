// 웹 화면용 데이터: 실제 환경 기록(data/live), 서버가 처리한 장애(store), 실험 데이터·시나리오(RCAEval + 녹화된 AI 결과)를
// 화면이 그대로 그릴 수 있는 같은 모양(뷰 모델)으로 바꾼다. 숫자는 전부 기록·evaluate.js에서 계산한다.
const fs = require('fs');
const path = require('path');
const Core = require('../core.js');
const RE2 = require('../re2.js');
const { evaluate } = require('../evaluate.js');
const Slack = require('../lib/slack.js');
const { RECOVER, limitOf, surgeLimitOf } = require('../live/recovery.js');

const ROOT = path.join(__dirname, '..');
const A = Core.ACTION_KO, S = Core.short;
const ACT = Slack.ACT_SHORT;
const SVC_KO = Slack.SVC_KO;
const FAULT_KO = { cpu: 'CPU 과부하', mem: '메모리 과다 사용', disk: '디스크 과부하', delay: '네트워크 지연', loss: '패킷 손실', socket: '연결(소켓) 고갈', deploy: '나쁜 배포', traffic: '트래픽 급증' };
const TOOL_KO = { list_alerts: '알람 목록', get_metrics: '지표(응답 시간·CPU 등)', get_trace_calls: '트레이스(서비스 간 호출 기록)', get_logs: '로그', get_deploy_history: '배포 기록', get_runbook: '런북(장애 대응 매뉴얼)' };
const kst = (ms) => new Date(ms + 9 * 3600e3);
const md = (ms) => { const d = kst(ms); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };
const hhmm = (ms) => kst(ms).toISOString().slice(11, 16);
const hhmmss = (ms) => kst(ms).toISOString().slice(11, 19);
const when = (ms) => `${md(ms)} ${hhmm(ms)}`;
const mins = (m) => (m == null ? '-' : `${Math.round(m * 10) / 10}분`);
const SOURCE_KO = { live: '실제 환경', server: '실제 환경', rcaeval: '실험 데이터', scenario: '직접 만든 시나리오' };
const PHASE = {
  investigating: ['AI 분석 중', 'wait'], pending: ['승인 대기', 'wait'], manual: ['담당자 확인', 'wait'], executing: ['조치 실행 중', 'wait'], verifying: ['회복 확인 중', 'wait'],
  recovered: ['회복', 'ok'], rejected: ['거절됨', 'none'], failed: ['실행 실패', 'bad'], gave_up: ['미회복', 'bad'], check_manually: ['직접 확인 필요', 'wait'], no_page: ['호출 없음', 'none'],
};

// ── 실제 환경 기록 (docker로 띄운 Online Boutique에 장애를 넣고 실제로 조치한 실행 3건) ──
const LIVE_TEXT = {
  deploy: { title: 'checkout 서비스 배포 후 주문 처리 지연', todo: ['v2의 지연 원인 수정 후 재배포', '장애 회고 작성'] },
  runaway: { title: 'currency(환율) 서비스 CPU 폭주', todo: ['폭주 프로세스가 생긴 원인 조사', '장애 회고 작성'] },
  traffic: { title: '할인 행사 트래픽 4배 급증, 주문 지연', todo: ['행사 종료 후 복제본 수 원래대로', '장애 회고 작성'] },
};
function loadLiveRuns(dir = path.join(ROOT, 'data', 'live')) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.includes('.partial')).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f))));
}

function didText(type, res) {
  if (type === 'rollback') return `롤백${res && res.from ? ` ${res.from} → ${res.to}` : ''}`;
  if (type === 'scaleout') return `스케일아웃${res && res.from != null ? ` ${res.from} → ${res.to}개` : ''}`;
  return A[type] || type;
}
function reversibleText(type, deploys, svc) {
  if (type === 'rollback') { const d = (deploys || []).find((x) => x.service === svc); return `가능 (${d ? d.version : '새 버전'} 다시 배포)`; }
  if (type === 'scaleout') return '가능 (복제본 수 원래대로)';
  if (type === 'restart') return '해당 없음 (설정은 그대로, 프로세스만 다시 시작)';
  return '-';
}
function causeOf(r, deploys) {
  if (!r || !r.root) return null;
  const dep = (deploys || []).find((d) => d.service === r.root && !d.rollback);
  const cards = [
    r.rootEvidence && { title: '원인 서비스 근거', text: r.rootEvidence },
    r.checklist && r.checklist.user_impact && { title: '사용자 영향 근거', text: r.checklist.user_impact.evidence },
    r.checklist && r.checklist.actionability && { title: '조치 근거', text: r.checklist.actionability.evidence },
  ].filter(Boolean).slice(0, 3);
  return {
    conclusion: dep ? `${r.root} 새 버전(${dep.version}) 배포` : `원인 서비스 ${r.root}`,
    summary: r.summary || '',
    cards,
    calls: (r.calls || []).map((c) => ({ name: c.name, nameKo: TOOL_KO[c.name] || c.name, input: c.input, output: c.output })),
    aiFailed: !!r.aiFailed, aiFailKind: r.aiFailKind,
  };
}
function ruleOf(r) {
  const rc = r.rule || {};
  const lines = [];
  if (r.verdict === '즉시 호출') lines.push('기준: 응답 시간이 평소의 2배 이상이면서 +100ms, 또는 5xx 1% 이상이 이어짐');
  if (rc.impactText) lines.push(rc.impactText);
  if (rc.urgencyText) lines.push(rc.urgencyText);
  if (r.aiFailed) lines.push('AI 원인 분석 실패 · 규칙 판정만 적용');
  else if (r.review) lines.push(r.floorNote);
  else if (r.llmVerdict || r.mode === 'llm' || r.model) lines.push(`AI 판정도 ${r.verdict}로 일치`);
  if (rc.floor === '즉시 호출') lines.push('규칙이 정한 등급은 AI가 낮출 수 없음');
  const head = r.verdict === '즉시 호출' ? '사용자 영향이 있고 계속 이어짐' : r.verdict === '대시보드' ? (rc.impact ? '사용자 영향이 짧게 끝남' : '사용자 영향 없음') : r.verdict === '무시' ? r.ignoreReason : '알람 없음';
  return { head, lines };
}
function impactOf(d, r) {
  const kind = d.latText ? `${(SVC_KO[d.svc] || S(d.svc || '')).replace(/ 응답$/, '')} 응답이 평소보다 ${d.times ? `약 ${d.times >= 20 ? Math.round(d.times / 10) * 10 : Math.round(d.times)}배` : ''} 느려짐` : d.title;
  const lines = [];
  if (d.latText) lines.push(d.latText);
  lines.push(d.errText + (d.errPct === 0 ? ' (실패 없이 느려지기만 함)' : ''));
  lines.push(`관련 알람 ${d.alerts}건 → 장애 1건으로 묶음`);
  return { head: kind, lines };
}
// limitMs: 회복 기준선 (있으면 점선은 이 기준선, 평소선은 옅은 실선으로 같이 그림)
function chartFrom(points, baseMs, marks, { label = '사용자 응답 시간', unit = 'ms', limitMs = null } = {}) {
  return points.length ? { points, baseMs, marks, label, unit, limitMs } : null;
}

function liveVM(run) {
  const T = LIVE_TEXT[run.scenario] || { title: run.title.replace(/ \(실제 환경\)$/, ''), todo: ['장애 회고 작성'] };
  const j = run.judged;
  const r = { ...j, groups: j.groups.map((g) => ({ ...g, alerts: Array(g.count).fill(0) })) };
  const ev = (type) => run.events.filter((e) => e.type === type);
  const firstAct = ev('action')[0], firstDec = ev('decision')[0], rec = ev('recovered')[0], alertE = ev('alert')[0];
  const errs = run.buckets.filter((b) => b.from >= run.inject_at && (!firstAct || b.from < firstAct.t)).map((b) => b.front_err || 0);
  const d = Slack.describe({ alerts: run.episode.alerts, title: T.title }, r, { baseMs: run.baseline.p90_ms, errPct: errs.length ? Math.max(...errs) : null });
  const acts = ev('action').map((e, k) => ({ type: ev('decision')[k] ? ev('decision')[k].detail.choice : j.action.type, at: e.t, result: e.detail }));
  const startedAt = alertE ? alertE.t : run.inject_at;
  const surge = rec && /급증/.test(rec.text);
  const cutoff = (rec ? rec.t : run.events[run.events.length - 1].t) + 60e3;
  const pts = run.buckets.filter((b) => b.from >= run.inject_at - 150e3 && b.from <= cutoff && b.front_p90 != null).map((b) => [b.from + 15e3, b.front_p90]);
  const decisions = ev('decision').map((e) => ({ status: e.detail.choice === j.action.type || /승인/.test(e.text) ? '승인' : '다른 조치', action: e.detail.choice, by: '온콜', via: '기록', at: e.t }));
  const afterRec = rec ? rec.detail.after_action_min : null;
  return {
    id: run.id, source: 'live', sourceKo: '실제 환경', recorded: true,
    verdict: j.verdict, review: !!j.floorNote && /검토/.test(j.floorNote),
    status: rec ? '회복' : '미회복', statusTone: rec ? 'ok' : 'bad', statusText: rec ? `회복 · ${mins(run.summary.total_min)}` : '미회복',
    startedAt, recoverMin: rec ? run.summary.total_min : null,
    banner: `실제 환경 · ${when(startedAt)} 발생${rec ? ` · ${mins(Math.round(run.summary.total_min))} 만에 회복` : ''}`,
    title: T.title, outcome: rec ? `${acts.map((a) => A[a.type]).join(' → ')}으로 회복` : '회복 안 됨',
    listAction: acts.map((a) => ACT[a.type] || A[a.type]).join(' → '),
    summary: { team: d.team, root: j.root, did: acts.map((a) => didText(a.type, a.result)).join(' → ') || '-', next: rec ? T.todo[0] : '담당자 직접 확인' },
    impact: impactOf(d, r), rule: ruleOf(r), cause: causeOf(r, run.episode.meta && run.episode.meta.deploys),
    action: {
      type: j.action.type, svc: j.root, label: `${j.root} ${A[j.action.type]}`, effect: j.action.expected_effect, reversible: reversibleText(j.action.type, run.episode.meta && run.episode.meta.deploys, j.root), reversibles: Object.fromEntries(['rollback', 'restart', 'scaleout'].map((x) => [x, reversibleText(x, run.episode.meta && run.episode.meta.deploys, j.root)])),
      fallback: A[j.fallback] || '-', allowed: ((Core.RUNBOOK[j.root] || {}).actions || []).filter((t) => ACT[t]), step: 0,
      recorded: { decisions, actions: acts.map((a) => ({ ...a, text: `${didText(a.type, a.result)} 실행 완료` })) },
      commands: Object.fromEntries(acts.filter((a) => a.result && a.result.command).map((a) => [a.type, a.result.command])), // 기록된 실제 명령
    },
    recovery: rec ? {
      head: surge ? `${A[acts[acts.length - 1].type]} 뒤 알람 해제 기준 아래로 회복 (트래픽 급증 중)` : `${A[acts[acts.length - 1].type]} ${Math.round(afterRec)}분 뒤 평소 수준으로 회복`,
      rule: surge ? `회복 기준: 트래픽 급증 중이라 알람 해제 기준(${surgeLimitOf(run.baseline.p90_ms)}ms) 미만이 3분 연속` : `회복 기준: 평소의 120%와 +10ms 중 큰 값(${limitOf(run.baseline.p90_ms)}ms) 이하가 3분 연속`,
      chart: chartFrom(pts, run.baseline.p90_ms, [
        { n: '①', t: run.inject_at, text: `장애 시작 ${hhmm(run.inject_at)}`, tone: 'start' },
        firstDec && { n: '②', t: firstDec.t, text: `${ACT[firstDec.detail.choice] || '조치'} 승인 ${hhmm(firstDec.t)}`, tone: 'act' },
        { n: '③', t: rec.t, text: `회복 확인 ${hhmm(rec.t)}`, tone: 'ok' },
      ].filter(Boolean), { limitMs: surge ? surgeLimitOf(run.baseline.p90_ms) : limitOf(run.baseline.p90_ms) }),
    } : null,
    timeline: run.events.filter((e) => e.type !== 'baseline').map((e) => ({ t: hhmmss(e.t), text: liveEventText(e, j), strong: ['decision', 'recovered'].includes(e.type), after: firstDec ? e.t >= firstDec.t && e.type !== 'proposal' : false })),
    todo: rec ? T.todo : ['담당자 직접 확인'],
  };
}
function liveEventText(e, j) {
  switch (e.type) {
    case 'inject': return `장애 주입: ${e.text}`;
    case 'alert': return `알람 발생 · '${j.verdict}' 판정, Slack으로 담당자 호출`;
    case 'investigate': return 'AI 원인 분석 시작';
    case 'proposal': return `AI 원인 분석 완료 · ${A[j.action.type]} 제안`;
    case 'decision': return `온콜 승인 (기록) · ${A[e.detail.choice]}`;
    case 'action': return `${e.text.replace('실제 실행: ', '실행: ')}${e.detail && e.detail.from != null ? ` (${e.detail.from} → ${e.detail.to})` : ''}`;
    case 'not_recovered': return `미회복 · ${e.text}`;
    case 'proposal2': return e.text;
    case 'recovered': return '회복 확인';
    default: return e.text;
  }
}

// ── 실험 데이터(RCAEval 30건) + 직접 만든 시나리오(8건): 녹화된 AI 결과, 조치는 모의 실행 ──
let EXP = null;
function experiments() {
  if (EXP) return EXP;
  const dir = path.join(ROOT, 'data', 'cases');
  const cases = Object.fromEntries(fs.readdirSync(dir).filter((f) => f.startsWith('re2ob')).map((f) => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(dir, f)))]));
  const scen = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'scenarios.json')));
  const Recorded = require('../recorded.js');
  const episodes = [...Object.values(cases).map((c) => Core.buildEpisode(c)), ...scen.map((s) => Core.buildEpisode(cases[s.base], s))];
  // index.html의 resultFor와 같은 계산: 규칙 판정 + 녹화된 AI 결과 + 규칙 하한선
  const resultFor = (ep) => {
    const r = Core.ruleJudge(ep), rec = Recorded[ep.id];
    if (!rec || r.verdict === '무시' || !r.groups.length) return { ...r, verdict: r.groups.length || r.verdict === '무시' ? r.verdict : '알람 없음' };
    const f = Core.applyFloor(r.rule.floor, rec.llmVerdict);
    return { ...r, ...rec, mode: 'llm', verdict: f.verdict, review: f.review, floorNote: f.note, owner: (Core.RUNBOOK[rec.root] || {}).owner || '서비스 담당 온콜' };
  };
  const results = episodes.map(resultFor);
  const ev = evaluate(episodes, results);
  const sens = fs.existsSync(path.join(ROOT, 'data', 'sensitivity.json')) ? JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'sensitivity.json'))) : null;
  EXP = { episodes, results, ev, sens, byId: Object.fromEntries(episodes.map((e, i) => [e.id, i])) };
  return EXP;
}

function expTitle(ep) { return ep.kind === 'scenario' ? ep.title : `${S(ep.truth.root)} ${FAULT_KO[ep.truth.fault] || ep.truth.fault} 주입 실험`; }
function expVM(ep, r) {
  const startedAt = ep.alerts.length ? Math.min(...ep.alerts.map((a) => new Date(a.firedAt).getTime())) : ep.caseData.inject_time * 1000;
  const page = r.verdict === '즉시 호출' && r.action;
  const d = r.groups && r.groups.length ? Slack.describe(ep, r) : null;
  const sims = page ? Object.fromEntries(((Core.RUNBOOK[r.root] || {}).actions || [r.action.type]).filter((t) => ACT[t]).map((t) => [t, Core.simulate(ep, r, t)])) : {};
  const sim = page ? sims[r.action.type] || Core.simulate(ep, r, r.action.type) : null;
  // 조치별 모의 회복 그래프 (심사용 계정이 다른 조치를 골라도 그 조치의 결과를 보여 줌)
  const recoveryOf = (type, sm) => {
    const step = 60e3, t0 = startedAt;
    const tApprove = t0 + 4 * step;
    const pts = [[t0 - 2 * step, sm.baseline], [t0 - step, sm.baseline], [t0, sm.before], [t0 + step, sm.before], [t0 + 2 * step, sm.before], [t0 + 3 * step, sm.before], [tApprove, sm.before], ...sm.after.map((v, i) => [tApprove + (i + 1) * step, v])];
    const okIdx = sm.ok ? sm.after.findIndex((v) => v <= sm.baseline * 1.2) : -1;
    const ch = chartFrom(pts, sm.baseline, [
      { n: '①', t: t0, text: '장애 시작', tone: 'start' }, { n: '②', t: tApprove, text: `${ACT[type]} 승인`, tone: 'act' },
      okIdx >= 0 && { n: '③', t: tApprove + (okIdx + 1) * step, text: '회복 확인', tone: 'ok' },
    ].filter(Boolean), { label: `${S(sm.watch)} ${sm.label} (모의)`, unit: sm.unit });
    return { head: sm.ok ? `${A[type]} 뒤 장애 전 수준으로 회복 (모의 실행)` : `${A[type]} 뒤에도 회복 안 됨 (모의 실행) · 다음 조치 ${type === r.action.type ? A[r.fallback] || '-' : '담당자 확인'} 제안`, rule: `회복 기준: 장애 전 값의 120% 이하 · ${sm.assumption}`, chart: ch };
  };
  const recovery = sim ? recoveryOf(r.action.type, sim) : null;
  const recoveries = page ? Object.fromEntries(Object.entries(sims).map(([k, sm]) => [k, recoveryOf(k, sm)])) : null;
  const status = !r.groups || !r.groups.length ? ['알람 없음', 'none'] : !page ? ['호출 없음', 'none'] : sim.ok ? ['회복 (모의)', 'ok'] : ['미회복 (모의)', 'bad'];
  const t = (k) => hhmm(startedAt + k * 60e3);
  return {
    id: ep.id, source: ep.kind, sourceKo: SOURCE_KO[ep.kind], recorded: true, simulated: true,
    verdict: r.verdict, review: !!r.review, status: status[0], statusTone: status[1], statusText: status[0],
    startedAt, recoverMin: null,
    banner: `${SOURCE_KO[ep.kind]} · ${when(startedAt)} 첫 알람 · 조치는 모의 실행`,
    title: expTitle(ep), outcome: d ? d.title : '알람 없음',
    listAction: page ? ACT[r.action.type] || A[r.action.type] : '-',
    summary: { team: d ? d.team : '-', root: r.root || '-', did: page ? `${ACT[r.action.type]} (모의)` : '-', next: page ? (sim.ok ? '장애 회고 작성' : `${A[r.fallback] || '담당자 확인'} 승인 요청`) : r.verdict === '대시보드' ? '근무 시간에 확인' : '-' },
    impact: d ? impactOf(d, r) : { head: '알람 없음', lines: [] }, rule: ruleOf(r), cause: r.mode === 'llm' ? causeOf(r, ep.meta.deploys) : null,
    action: page ? {
      type: r.action.type, svc: r.root, label: `${r.root} ${A[r.action.type]}`, effect: r.action.expected_effect, reversible: reversibleText(r.action.type, ep.meta.deploys, r.root), reversibles: Object.fromEntries(['rollback', 'restart', 'scaleout'].map((x) => [x, reversibleText(x, ep.meta.deploys, r.root)])),
      fallback: A[r.fallback] || '-', allowed: Object.keys(sims), step: 0,
      sims: Object.fromEntries(Object.entries(sims).map(([k, s]) => [k, { ok: s.ok, text: `${S(r.root)} ${A[k]} 모의 실행 · ${s.ok ? '회복' : '회복 안 됨'} (${S(s.watch)} ${s.label} ${s.before}${s.unit} → ${s.after[s.after.length - 1]}${s.unit})` }])),
    } : null,
    recovery, recoveries,
    timeline: [
      { t: t(0), text: `알람 ${ep.alerts.length}건 · '${r.verdict}' 판정${page ? ', Slack으로 담당자 호출' : ''}` },
      r.mode === 'llm' && { t: '', text: `AI 원인 분석 완료 (녹화본) · 원인 ${r.root}${page ? ` · ${A[r.action.type]} 제안` : ''}` },
      page && { t: t(4), text: `온콜 승인 · ${A[r.action.type]} (데모)`, strong: true, after: true },
      page && { t: t(4), text: `모의 실행: ${sim.message}`, after: true },
    ].filter(Boolean),
    todo: page ? (sim.ok ? ['장애 회고 작성'] : [`다음 조치(${A[r.fallback] || '-'}) 승인`, '담당자 직접 조사']) : r.verdict === '대시보드' ? ['근무 시간에 대시보드 확인'] : [],
  };
}

// ── 서버가 처리한 장애 (Alertmanager 웹훅으로 들어온 것) ──
function serverVM(inc, trail = []) {
  const r = inc.result;
  const ep = { id: inc.dataset || inc.id, title: inc.title, alerts: inc.alerts };
  const d = r.groups && r.groups.length ? Slack.describe(ep, r) : null;
  const startedAt = inc.createdAt; // 서버가 알람을 받은 시각 (저장된 사례를 다시 보낸 경우 알람 안의 시각은 과거라서)
  const [st, tone] = PHASE[inc.phase] || [inc.phase, 'wait'];
  const recAct = inc.actions.find((a) => a.recovery && a.recovery.recovered);
  const firstDec = inc.decisions.find((x) => x.status !== '거절');
  const minutesTo = inc.recoveredAt ? (inc.recoveredAt - inc.createdAt) / 60e3 : null;
  let recovery = null;
  const wins = inc.actions.flatMap((a) => (a.recovery && a.recovery.wins) || []);
  if (wins.length && inc.baseMs != null) {
    // 장애 중 값: 감시기가 보낸 사용자 응답(frontend) 알람 값. 조치 전 것만
    const act0 = inc.actions[0];
    const pre = inc.alerts.filter((a) => a.labels.scope === 'user' && a.labels.service === 'frontend' && a.annotations && a.annotations.unit === 'ms' && a.annotations.value != null && a.firedAt && Date.parse(a.firedAt) < act0.at)
      .map((a) => [Date.parse(a.firedAt), a.annotations.value])
      // 알람을 보낸 뒤 감시기가 30초마다 넘긴 측정값 (조치 전까지)
      .concat((inc.liveSamples || []).filter((s) => s.at < act0.at).map((s) => [s.at, s.p90_ms]))
      .sort((a, b) => a[0] - b[0]);
    // 마지막 값 ~ 조치 사이가 90초 넘게 비면(감시기가 꺼져 있었을 때 등) 측정 없는 구간이라 점선(세 번째 값 true)으로: 조치 전까지 회복 전이라 마지막 값을 이어 둠
    const gap = pre.length && act0.at - pre[pre.length - 1][0] > 90e3 ? [[act0.at, pre[pre.length - 1][1], true]] : [];
    const startAt = pre.length ? pre[0][0] : startedAt;
    // 조치 뒤: 감시기 30초 값이 있으면 그대로 그림 (1분 창 끝에만 찍으면 실제보다 천천히 떨어져 보여서). 없으면 회복 확인 1분 창 값
    const endAt = inc.recoveredAt || wins[wins.length - 1].to;
    const postLive = (inc.liveSamples || []).filter((s) => s.at > act0.at && s.at <= endAt && s.p90_ms != null).map((s) => [s.at, s.p90_ms]).sort((a, b) => a[0] - b[0]);
    const winPts = wins.filter((w) => w.p90_ms != null).map((w) => [w.to, w.p90_ms]);
    // 마지막 회복 판정 창이 감시기 마지막 값보다 늦게 끝나면 그 창 값까지 이어 ③ 점에 닿게 함
    const lastWin = winPts[winPts.length - 1];
    const post = postLive.length ? postLive.concat(lastWin && lastWin[0] > postLive[postLive.length - 1][0] ? [lastWin] : []) : winPts;
    recovery = {
      head: recAct ? `${A[recAct.type]} ${Math.round((recAct.recovery.passedAt - recAct.at) / 60e3)}분 뒤 평소 수준으로 회복` : '아직 회복 기준 미달',
      rule: `회복 기준: 평소의 120%와 +10ms 중 큰 값(${limitOf(inc.baseMs)}ms) 이하가 ${RECOVER.minutes}분 연속`,
      chart: chartFrom([...pre, ...gap, ...post], inc.baseMs, [
        { n: '①', t: startAt, text: `장애 시작 ${hhmm(startAt)}`, tone: 'start' },
        firstDec && { n: '②', t: firstDec.at, text: `${ACT[firstDec.action]} 승인 ${hhmm(firstDec.at)}`, tone: 'act' },
        inc.recoveredAt && { n: '③', t: inc.recoveredAt, text: `회복 확인 ${hhmm(inc.recoveredAt)}`, tone: 'ok' },
      ].filter(Boolean), { limitMs: limitOf(inc.baseMs) }),
    };
  }
  const prop = inc.proposal;
  return {
    id: inc.id, source: 'server', sourceKo: '실제 환경', recorded: false,
    verdict: r.verdict, review: !!r.review, status: st, statusTone: tone, statusText: inc.phase === 'recovered' ? `회복 · ${mins(minutesTo)}` : st,
    startedAt, recoverMin: minutesTo, phase: inc.phase,
    banner: `실제 환경 · ${when(startedAt)} 발생${minutesTo != null ? ` · ${mins(Math.round(minutesTo))} 만에 회복` : ''}`,
    title: d ? d.title : inc.title, outcome: inc.phase === 'recovered' ? `${inc.actions.map((a) => A[a.type]).join(' → ')}으로 회복` : st,
    listAction: inc.actions.length ? inc.actions.map((a) => ACT[a.type]).join(' → ') : prop ? `${ACT[prop.type]} (제안)` : '-',
    summary: { team: d ? d.team : '-', root: r.root || '-', did: inc.actions.map((a) => didText(a.type, a.result)).join(' → ') || '-', next: inc.phase === 'recovered' ? '장애 회고 작성' : inc.phase === 'pending' ? `${A[prop.type]} 승인` : st },
    impact: d ? impactOf(d, r) : { head: inc.title, lines: [] }, rule: ruleOf(r), cause: r.calls && r.calls.length ? causeOf(r, inc.deploys) : r.aiFailed ? causeOf(r, inc.deploys) : null,
    action: prop ? {
      type: prop.type, svc: prop.svc, label: `${prop.svc} ${A[prop.type]}`, effect: inc.step === 0 ? r.action.expected_effect : '이전 조치로 회복되지 않아 다음 조치', reversible: reversibleText(prop.type, inc.deploys, prop.svc), reversibles: Object.fromEntries(['rollback', 'restart', 'scaleout'].map((x) => [x, reversibleText(x, inc.deploys, prop.svc)])),
      fallback: A[r.fallback] || '-', allowed: ((Core.RUNBOOK[prop.svc] || {}).actions || ['restart', 'scaleout', 'rollback']).filter((t) => ACT[t]), step: inc.step,
      decision: inc.decision, decisions: inc.decisions, actions: inc.actions.map((a) => ({ type: a.type, at: a.at, text: a.error ? `${A[a.type]} 실행 실패: ${a.error}` : `${didText(a.type, a.result)} 실행 완료`, command: a.result && a.result.command })),
    } : null,
    recovery,
    timeline: trail.map((e) => ({ t: hhmmss(e.at), text: e.text, strong: ['decision', 'recovery'].includes(e.type) })), // 감사 로그 (추가만 하는 파일)
    timelineTitle: '진행 기록 (감사 로그)',
    todo: inc.phase === 'recovered' ? ['장애 회고 작성'] : inc.phase === 'pending' ? [`${A[prop.type]} 승인 여부 결정`] : inc.phase === 'gave_up' || inc.phase === 'failed' ? ['담당자가 직접 조사'] : [],
  };
}

// ── 목록·요약 ──
function listData(store, filter) {
  const live = [...loadLiveRuns().map(liveVM), ...store.list().filter((i) => i.result && i.result.verdict === '즉시 호출').map((i) => serverVM(i))].sort((a, b) => b.startedAt - a.startedAt);
  const rec = live.filter((x) => x.recoverMin != null && x.status === '회복');
  const cards = {
    active: live.filter((x) => x.statusTone === 'wait').length,
    recovered: rec.length,
    avgMin: rec.length ? Math.round((rec.reduce((s, x) => s + x.recoverMin, 0) / rec.length) * 10) / 10 : null,
  };
  const E = experiments();
  const exp = (kind) => E.episodes.map((ep, i) => [ep, E.results[i]]).filter(([ep]) => ep.kind === kind).map(([ep, r]) => expVM(ep, r));
  const rows = filter === 'rcaeval' ? exp('rcaeval') : filter === 'scenario' ? exp('scenario') : live;
  return { rows, cards, counts: { live: live.length, rcaeval: E.episodes.filter((e) => e.kind === 'rcaeval').length, scenario: E.episodes.filter((e) => e.kind === 'scenario').length } };
}
function detail(store, id) {
  const inc = store.get(id);
  if (inc) return serverVM(inc, store.auditOf(id));
  const run = loadLiveRuns().find((r) => r.id === id);
  if (run) return liveVM(run);
  const E = experiments();
  if (E.byId[id] != null) return expVM(E.episodes[E.byId[id]], E.results[E.byId[id]]);
  return null;
}
function verifyData() {
  const E = experiments();
  const pct = (o) => (o.n ? Math.round((o.ok / o.n) * 100) : 0);
  // Gemini vs Claude Sonnet 비교 (12/8, scripts/compare_claude.js 결과). 없으면 카드 안 보임
  const mf = path.join(ROOT, 'data', 'timing_claude_sonnet.json');
  const models = fs.existsSync(mf) ? JSON.parse(fs.readFileSync(mf, 'utf8')).summary : null;
  return { ev: E.ev, pct, sens: E.sens, models, live: loadLiveRuns().length, counts: { rcaeval: E.episodes.filter((e) => e.kind === 'rcaeval').length, scenario: E.episodes.filter((e) => e.kind === 'scenario').length }, titleOf: (id) => expTitle(E.episodes[E.byId[id]]) };
}

module.exports = { listData, detail, verifyData, experiments, liveVM, serverVM, expVM, when, hhmm };
