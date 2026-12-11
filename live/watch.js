// 실제 환경 감시기: 쇼핑몰에 가짜 사용자 부하를 계속 주면서 30초마다 지표·트레이스·로그를 모으고,
// 알람 기준을 넘으면 Alertmanager 웹훅 형식으로 온콜 웹사이트(/alertmanager)에 보낸다.
// 그다음(규칙 판정 → Slack → AI 조사 → 웹 승인 → 실제 조치 → 회복 판정)은 server.js가 한다.
// 사용 (VM의 SSH 창): node live/watch.js        ← 켜 두기
//       다른 SSH 창에서: node live/inject.js deploy   ← 장애 넣기
// 옵션: --users 6 (가짜 사용자 수) · --warmup 2 · --baseline 3 (분) · --no-reset (처음 상태로 안 돌림)
require('../lib/env.js').loadEnv();
const fs = require('fs');
const path = require('path');
const RE2 = require('../re2.js');
const Core = require('../core.js');
const { toWebhook } = require('../lib/alertmanager.js');
const { Collector, toCase, BUCKET_S, sleep } = require('./collector.js');
const ops = require('./ops.js');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const USERS = +opt('users', 6), WARM_MIN = +opt('warmup', 2), BASE_MIN = +opt('baseline', 3);
const SERVER = process.env.ALERT_URL || `http://127.0.0.1:${process.env.PORT || 8787}/alertmanager`;
const SAMPLES = SERVER.replace(/\/alertmanager.*$/, '/api/live-samples'); // 처리 중인 장애의 측정값 (그래프용)
const OUT = path.join(__dirname, '..', 'data', 'state', 'live_now');
const GROUP_WAIT_MS = 50e3;   // 첫 알람 뒤 연관 알람을 모으는 시간 (Alertmanager group_wait와 같은 역할)
const CLEAR_MIN = 4;           // 영향 알람이 이만큼 안 나면 '끝남'으로 보고 다음 장애를 받을 준비
const KEEP_MIN = 30;           // 장애가 없으면 이 간격으로 평소 구간을 새로 잡음
const MAX_WAIT_MIN = 10;          // 긴급 조건이 안 돼도 영향이 이만큼 이어지면 보냄
const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(11, 19);
const log = (...a) => console.log(`[${kst(Date.now())}]`, ...a);

(async () => {
  if (!args.includes('--no-reset')) { log('처음 상태로 되돌리는 중 (모든 서비스 v1, 복제본 1)...'); await ops.reset({}); await sleep(30000); }
  const col = new Collector({ users: USERS });
  let watchFrom = null, firstAt = null, sentId = null, lastImpactAt = 0;

  col.onBucket(async (b) => {
    const all = b.client.all;
    if (!watchFrom) {
      const need = (WARM_MIN + BASE_MIN) * 60 / BUCKET_S;
      log(`평소 측정 중 ${col.buckets.length}/${need} · 사용자 응답 p90 ${Math.round(all.p90_ms)}ms, 5xx ${all.err_pct}%`);
      if (col.buckets.length >= need) { watchFrom = b.to; log('감시 시작. 이제 장애를 넣어도 됩니다 (다른 SSH 창: node live/inject.js deploy)'); }
      return;
    }
    // 오래 켜 두면: 처리 중인 장애가 없을 때 KEEP_MIN분마다 최근 BASE_MIN분을 새 '평소'로 삼는다 (구간이 끊기지 않게)
    if (!sentId && !firstAt && b.to - watchFrom > KEEP_MIN * 60e3) { watchFrom = b.to; log('평소 구간을 최근 값으로 갱신'); }
    const baseStart = watchFrom - BASE_MIN * 60e3;
    col.buckets.splice(0, col.buckets.findIndex((x) => x.from >= baseStart)); // 메모리 정리
    const recent = col.buckets.filter((x) => x.from >= baseStart);
    const id = `live_watch_${new Date(watchFrom).toISOString().slice(0, 16).replace(/[-:T]/g, '')}_${b.i}`;
    const c = toCase(recent, { id, injectMs: watchFrom, label: { service: 'unknown', fault: 'unknown' } });
    const since = sentId ? lastImpactAt - 60e3 : Date.now() - 5 * 60e3;
    const alerts = RE2.makeAlerts(c).filter((a) => new Date(a.firedAt).getTime() >= Math.max(watchFrom, since));
    const impact = alerts.filter((a) => Core.IMPACT.includes(a.labels.alertname));
    if (impact.length) lastImpactAt = Date.now();
    log(`사용자 응답 p90 ${Math.round(all.p90_ms)}ms, 5xx ${all.err_pct}% · 알람 ${alerts.length}건(사용자 영향 ${impact.length})${sentId ? ' · 처리 중인 장애 있음' : ''}`);

    if (sentId) { // 이미 보낸 장애: 측정값은 계속 넘기고(Slack 다시 안 보냄), 영향 알람이 CLEAR_MIN분 동안 없으면 다시 받을 준비
      fetch(SAMPLES, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dataset: sentId, at: b.to, p90_ms: all.p90_ms, err_pct: all.err_pct }), signal: AbortSignal.timeout(5000) })
        .catch((e) => log('측정값 보내기 실패:', e.message));
      if (Date.now() - lastImpactAt > CLEAR_MIN * 60e3) { log(`영향 알람이 ${CLEAR_MIN}분 동안 없음 → 다음 장애 받을 준비`); sentId = null; firstAt = null; }
      return;
    }
    if (!impact.length) { firstAt = null; return; }
    if (!firstAt) { firstAt = Date.now(); log(`알람 감지: ${impact[0].annotations.summary}`); }
    if (Date.now() - firstAt < GROUP_WAIT_MS) return;

    // 보낼 때 데이터 원천(지표·트레이스·로그·배포 기록) 스냅숏을 남겨 AI가 조회하게 한다
    // 언제 보내나: 규칙상 '즉시 호출'(사용자 영향 + 긴급성: 5분 이상 지속, 5xx 10% 이상, 자원 한도 임박)이 되면 바로.
    // 그 전에는 대시보드 수준이라 기다리고, 영향이 MAX_WAIT_MIN분 넘게 이어지면 그대로 보낸다 (Alertmanager의 for 조건과 같은 역할)
    const st = ops.load();
    const deploys = st.deploys.filter((d) => Date.now() - d.at < 24 * 3600e3 && !d.rollback).map((d) => ({ service: d.service, version: d.version, minutes_ago: Math.max(1, Math.round((Date.now() - d.at) / 60e3)), change: d.change, rollback_ready: d.rollback_ready }));
    const scenario = { id, title: '실제 환경 장애', meta: { deploys }, truth: null };
    const ep = Core.buildEpisode(c, scenario);
    const send = ep.alerts.filter((a) => new Date(a.firedAt).getTime() >= Math.max(watchFrom, since));
    const verdict = Core.ruleJudge({ ...ep, alerts: send }).verdict;
    const waitedMin = (Date.now() - firstAt) / 60e3;
    if (verdict !== '즉시 호출' && waitedMin < MAX_WAIT_MIN) { log(`규칙 판정 '${verdict}' · 사용자 영향 ${waitedMin.toFixed(1)}분째 (긴급 조건이 되면 바로 보냄)`); return; }
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, id + '.json'), JSON.stringify({ caseData: c, scenario }));
    const payload = toWebhook(send, { receiver: 'alarm-agent', dataset: id, externalURL: 'http://live-watch.local' });
    try {
      const r = await fetch(SERVER, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10000) });
      log(`알람 ${send.length}건 보냄 → ${r.status} (${id})`);
      if (r.ok) sentId = id; else firstAt = null;
    } catch (e) { log('알람 보내기 실패:', e.message); firstAt = null; }
  });

  await col.start();
  log(`가짜 사용자 ${USERS}명으로 부하 시작. 예열 ${WARM_MIN}분 + 평소 측정 ${BASE_MIN}분 뒤 감시를 시작합니다.`);
  process.on('SIGINT', () => { col.stop(); log('종료'); process.exit(0); });
})().catch((e) => { console.error(e); process.exit(1); });
