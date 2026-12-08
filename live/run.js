// 실제 환경 실행: 장애 주입 → 알람 → AI 조사 → 온콜 결정 → 실제 조치 → 실제 지표로 회복 판정 → 기록 저장
// 사용: node live/run.js <시나리오> [--choose restart|rollback|scaleout|ai] [--users 6]
//   시나리오: deploy (checkout 나쁜 배포), runaway (환율 서비스 CPU 폭주)
// 온콜 결정: 기본은 AI 제안 승인. --choose로 '다른 조치'를 고른 경우도 실제로 실행해 본다.
const fs = require('fs');
const path = require('path');
const RE2 = require('../re2.js');
const Core = require('../core.js');
const { investigate } = require('../lib/agent.js');
const { makeClient } = require('../lib/llm.js');
const { Collector, toCase, BUCKET_S, sleep } = require('./collector.js');
const ops = require('./ops.js');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const SCN = args[0] || 'deploy';
const CHOOSE = opt('choose', 'ai');
const BASE_MIN = +opt('baseline', 3);          // 평소 구간 (분)
const WARM_MIN = +opt('warmup', 2);            // 예열 구간 (분)
// 회복 기준: 평소의 120% 이하 3분 연속, 6분 안에 못 하면 다음 조치.
// 평소 값이 20ms 안팎으로 아주 작으면 120%가 측정 흔들림(±3~5ms)보다 좁아서, 최소 여유 10ms를 둔다.
const RECOVER = { ratio: 1.2, minMarginMs: 10, minutes: 3, giveUpMin: 6 };
const limitOf = (base) => Math.round(Math.max(base * RECOVER.ratio, base + RECOVER.minMarginMs));

const SCENARIOS = {
  deploy: {
    title: '배포 직후 주문 지연 (실제 환경)', root: 'checkoutservice', cause: 'deploy',
    inject: () => ops.deploy('checkoutservice', 'v2', '주문 검증 단계 추가 (v2)'),
    injectText: 'checkout v2 배포 (주문 처리에 검증 단계가 추가된 버전. 실수로 2초씩 걸림)',
  },
  runaway: {
    title: '환율 서비스 CPU 폭주 (실제 환경)', root: 'currencyservice', cause: 'cpu',
    inject: () => ops.injectRunaway('currencyservice', 3),
    injectText: '환율 서비스 컨테이너 안에 CPU를 다 쓰는 폭주 프로세스 3개 실행 (재시작하면 사라짐)',
  },
  traffic: {
    title: '할인 행사 트래픽 급증 (실제 환경)', root: 'currencyservice', cause: 'traffic', env: { CURRENCY_CPUS: '0.12' }, users: 24,
    inject: async (col) => { const t = Date.now(); col.load.setUsers(24); return { command: '가짜 사용자 6명 → 24명 (4배)', output: '', ms: Date.now() - t }; },
    injectText: '할인 행사 시작: 가짜 사용자 6명 → 24명 (트래픽 4배). 환율 서비스 복제본 1개(CPU 0.12코어 한도)가 감당 못 함',
  },
};
const scn = SCENARIOS[SCN];
if (!scn) { console.error('시나리오: ' + Object.keys(SCENARIOS).join(', ')); process.exit(1); }

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'data', 'live');
const runId = `live_${SCN}_${CHOOSE}_${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
const kstTime = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(11, 19);
const q = (arr, p) => { if (!arr.length) return null; const b = [...arr].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(p * b.length))]; };

const rec = { id: runId, scenario: SCN, title: scn.title, choose: CHOOSE, recover_rule: RECOVER, events: [], minutes: [], buckets: [] };
const partial = () => { try { fs.mkdirSync(OUT_DIR, { recursive: true }); fs.writeFileSync(path.join(OUT_DIR, runId + '.partial.json'), JSON.stringify(rec)); } catch {} };
const ev = (type, text, detail) => { const e = { t: Date.now(), type, text, ...(detail ? { detail } : {}) }; rec.events.push(e); console.log(`[${kstTime(e.t)}] ${type}: ${text}`); partial(); return e; };

(async () => {
  console.log('처음 상태로 되돌리는 중...');
  await ops.reset(scn.env || {});
  await sleep(30000); // 컨테이너가 새로 뜬 직후의 느린 구간은 평소 측정에서 뺌
  const col = new Collector({ users: +opt('users', 6) });
  const lat = []; // 사용자 요청 응답 시간 원자료 (1분 창 계산용)
  const origTake = col.load.take.bind(col.load);
  col.load.take = (a, b) => { const s = origTake(a, b); lat.push(...s.map((x) => ({ t: x.t, ms: x.ms, err: x.status >= 500 }))); return s; };

  let phase = 'baseline', injectMs = null, baseline = null, action = null, deadline = null, okRun = 0, actionsDone = [];
  let resolveDone; const done = new Promise((r) => (resolveDone = r));
  let busy = false, alertedAt = null, judged = null;

  // 1분 창 지표 (사용자 쪽 p90)
  function minuteWindows(fromMs, toMs) {
    const out = [];
    for (let s = fromMs; s + 60e3 <= toMs; s += 60e3) {
      const w = lat.filter((x) => x.t >= s && x.t < s + 60e3);
      out.push({ from: s, to: s + 60e3, p90_ms: q(w.map((x) => x.ms), 0.9), err_pct: w.length ? Math.round((1000 * w.filter((x) => x.err).length) / w.length) / 10 : null, n: w.length });
    }
    return out;
  }

  col.onBucket(async (b) => {
    rec.buckets.push({ from: b.from, front_p90: b.client.all.p90_ms, front_err: b.client.all.err_pct, n: b.client.all.n, checkout_p90: b.client.checkout.p90_ms, server: b.server, cpu: Object.fromEntries(Object.entries(b.stats).map(([k, v]) => [k, Math.round(v.cpu * 10) / 10])), replicas: Object.fromEntries(Object.entries(b.stats).map(([k, v]) => [k, v.replicas])) });
    console.log(`  ${kstTime(b.from)} 사용자 p90 ${b.client.all.p90_ms}ms, 5xx ${b.client.all.err_pct}%, 요청 ${b.client.all.n}`);
    if (busy) return;
    busy = true;
    try {
      // 처음 2분은 예열(컨테이너가 막 떠서 느림)이라 버리고, 그다음 3분을 평소로 잰다
      if (phase === 'baseline' && col.buckets.length >= (WARM_MIN + BASE_MIN) * 60 / BUCKET_S) {
        const w = lat.filter((x) => x.t >= b.to - BASE_MIN * 60e3 && x.t < b.to);
        baseline = { p90_ms: q(w.map((x) => x.ms), 0.9), rpm: Math.round(w.length / BASE_MIN), from: col.t0, to: b.to }; baseline.limit_ms = limitOf(baseline.p90_ms); baseline.surge_limit_ms = Math.round(Math.max(baseline.p90_ms * 1.5, baseline.p90_ms + 50)); // 알람 해제 기준
        ev('baseline', `평소 사용자 응답 시간 p90 = ${baseline.p90_ms}ms (장애 전 ${BASE_MIN}분)`);
        await sleep(Math.max(0, b.to + 60e3 * 0 - Date.now()));
        const r = await scn.inject(col);
        injectMs = Date.now();
        ev('inject', scn.injectText, r);
        phase = 'watch';
      } else if (phase === 'watch') {
        const c = toCase(col.buckets, { id: runId, injectMs, label: { service: scn.root, fault: scn.cause } });
        const alerts = RE2.makeAlerts(c).filter((a) => new Date(a.firedAt).getTime() >= injectMs - 30e3);
        const impact = alerts.filter((a) => Core.IMPACT.includes(a.labels.alertname));
        if (impact.length && !alertedAt) { alertedAt = Date.now(); ev('alert', `알람 발생: ${impact[0].annotations.summary}`, { alerts: alerts.map((a) => a.annotations.summary) }); }
        // 첫 알람 뒤 1분 더 모아서(연관 알람 묶기) 조사 시작
        if (alertedAt && Date.now() - alertedAt >= 50e3) {
          phase = 'investigate';
          const st = ops.load();
          const deploys = st.deploys.filter((d) => Date.now() - d.at < 24 * 3600e3 && !d.rollback).map((d) => ({ service: d.service, version: d.version, minutes_ago: Math.max(1, Math.round((Date.now() - d.at) / 60e3)), change: d.change, rollback_ready: d.rollback_ready }));
          const sc = { id: runId, title: scn.title, meta: { deploys, urgencyText: '장애가 난 지 몇 분밖에 안 돼서 1시간 내 한계 도달을 계산할 수 없음 → 판단 불가 항목은 있음으로 간주' }, truth: { root: scn.root, cause: scn.cause, verdict: '즉시 호출', incident: true } };
          const ep = Core.buildEpisode(c, sc);
          ep.alerts = ep.alerts.filter((a) => new Date(a.firedAt).getTime() >= injectMs - 30e3);
          rec.case = c; rec.episode = { id: ep.id, title: ep.title, meta: ep.meta, truth: ep.truth, alerts: ep.alerts };
          ev('investigate', `AI 조사 시작 (알람 ${ep.alerts.length}건)`);
          const t = Date.now();
          judged = await investigate(ep, { client: makeClient(), onEvent: (call) => console.log('    도구', call.name, JSON.stringify(call.input)) });
          rec.judged = { model: judged.model, verdict: judged.verdict, llmVerdict: judged.llmVerdict, floorNote: judged.floorNote, root: judged.root, owner: judged.owner, rootEvidence: judged.rootEvidence, checklist: judged.checklist, action: judged.action, fallback: judged.fallback, summary: judged.summary, rule: judged.rule, groups: judged.groups.map((g) => ({ service: g.service, kinds: g.kinds, count: g.alerts.length })), calls: judged.calls, seconds: Math.round((Date.now() - t) / 1000) };
          ev('proposal', `AI 판정: ${judged.verdict} · 원인 ${judged.root} · 담당 ${judged.owner} · 제안 ${Core.ACTION_KO[judged.action.type]}`, { summary: judged.summary });
          const choice = CHOOSE === 'ai' ? judged.action.type : CHOOSE;
          ev('decision', CHOOSE === 'ai' ? `온콜 승인: ${Core.ACTION_KO[choice]}` : `온콜이 다른 조치 선택: ${Core.ACTION_KO[choice]} (AI 제안은 ${Core.ACTION_KO[judged.action.type]})`, { choice, by: '온콜(기록 실행에서는 운영자가 대신 선택)' });
          await doAction(choice, judged.root);
        }
      } else if (phase === 'verify') {
        // 판정 기준표(알람 판정 기준 보완 설계안)를 따른다.
        // 회복: 평소 120%와 +10ms 중 큰 값 이하 3분 연속. 트래픽 급증 중(요청 수가 평소 2배 이상인 상태가 3분 지속)에는 평소로 못 돌아가므로
        // 알람 해제 기준(평소 1.5배와 +50ms 중 큰 값 미만 3분 연속)으로 대신한다. 5xx는 1% 미만이어야 한다.
        // 급증 = 이 1분 창으로 끝나는 최근 3분 동안 매분 요청 수가 평소의 2배 이상
        const surgeAt = (w) => [0, 1, 2].every((d) => lat.filter((x) => x.t >= w.to - (d + 1) * 60e3 && x.t < w.to - d * 60e3).length >= 2 * baseline.rpm);
        const wins = minuteWindows(action.at + 0, b.to).map((w) => {
          const surge = surgeAt(w);
          const limit = surge ? baseline.surge_limit_ms : limitOf(baseline.p90_ms);
          return { ...w, surge, limit, ok: w.p90_ms != null && (surge ? w.p90_ms < limit : w.p90_ms <= limit) && (w.err_pct || 0) < 1 };
        });
        rec.minutes = [...rec.minutes.filter((m) => m.from < action.at), ...wins.map((w) => ({ ...w, action: action.type }))];
        let run = 0; let passed = null;
        wins.forEach((w, k) => { run = w.ok ? run + 1 : 0; if (run === RECOVER.minutes && passed == null) passed = k; });
        if (passed != null) {
          const at = wins[passed].from + 60e3;
          ev('recovered', wins[passed].surge ? `회복 확인(트래픽 급증 중): 요청 수가 평소의 ${Math.round(wins[passed].n / baseline.rpm * 10) / 10}배인 상태에서 사용자 p90이 알람 해제 기준(평소 ${baseline.p90_ms}ms의 1.5배와 +50ms 중 큰 값 = ${baseline.surge_limit_ms}ms) 아래로 3분 연속 (${wins.slice(passed - 2, passed + 1).map((w) => w.p90_ms + 'ms').join(', ')}), 5xx 1% 미만` : `회복 확인: 사용자 p90이 평소(${baseline.p90_ms}ms)의 120%와 +10ms 중 큰 값(${limitOf(baseline.p90_ms)}ms) 이하로 3분 연속 (${wins.slice(passed - 2, passed + 1).map((w) => w.p90_ms + 'ms').join(', ')})`, { after_action_min: Math.round((at - action.at) / 6e3) / 10 });
          phase = 'tail'; deadline = Date.now() + 60e3;
        } else if (Date.now() - action.at > RECOVER.giveUpMin * 60e3) {
          ev('not_recovered', `${RECOVER.giveUpMin}분이 지나도 회복 기준 미달 (최근 1분 p90 ${wins.length ? wins[wins.length - 1].p90_ms : '-'}ms, 기준 ${limitOf(baseline.p90_ms)}ms)`);
          const tried = new Set(actionsDone.map((a) => a.type));
          const next = [judged.action.type, judged.fallback, 'rollback', 'restart'].find((x) => x && x !== 'none' && !tried.has(x));
          if (!next) { ev('give_up', '더 시도할 조치가 없어 사람에게 넘김'); phase = 'tail'; deadline = Date.now(); }
          else {
            ev('proposal2', `다음 조치 제안: ${Core.ACTION_KO[next]} (${next === judged.action.type ? 'AI가 처음 제안한 조치' : 'AI의 대체 조치'})`);
            ev('decision', `온콜 승인: ${Core.ACTION_KO[next]}`, { choice: next, by: '온콜(기록 실행에서는 운영자가 대신 선택)' });
            await doAction(next, judged.root);
          }
        }
      } else if (phase === 'tail' && Date.now() >= deadline) {
        phase = 'end'; resolveDone();
      }
    } catch (e) { ev('error', e.message); phase = 'end'; resolveDone(); }
    finally { busy = false; }
  });

  async function doAction(type, svc) {
    const r = await ops.execute(type, svc);
    action = { type, svc, at: Date.now() };
    actionsDone.push(action);
    ev('action', `실제 실행: ${Core.ACTION_KO[type]} ${svc}`, r);
    phase = 'verify';
  }

  await col.start();
  await done;
  col.stop();
  rec.baseline = baseline; rec.inject_at = injectMs; rec.env = scn.env || {};
  rec.summary = {
    detect_s: alertedAt ? Math.round((alertedAt - injectMs) / 1000) : null,
    recovered: rec.events.some((e) => e.type === 'recovered'),
    actions: actionsDone.map((a) => a.type),
    total_min: Math.round((rec.events[rec.events.length - 1].t - injectMs) / 6e3) / 10,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, runId + '.json'), JSON.stringify(rec, null, 1));
  try { fs.unlinkSync(path.join(OUT_DIR, runId + '.partial.json')); } catch {}
  console.log('저장:', path.join('data/live', runId + '.json'), JSON.stringify(rec.summary));
  process.exit(0);
})();
