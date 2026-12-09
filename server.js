// 알람 수신 서버: Prometheus Alertmanager 웹훅을 받아 판정하고 Slack으로 알린다.
//   node server.js            → http://localhost:8787  (데모 화면도 같이 띄움)
//   POST /alertmanager        ← Alertmanager webhook_config의 url로 이 주소를 넣으면 된다
//   GET  /api/audit           → 감사 기록 (알람 수신, 판정, Slack 전송, AI 결과·실패)
// 순서: 알람 수신 → 규칙 판정 즉시 → Slack 1차 알림 → AI 조사(시간 제한) → Slack 2차 알림(AI 결과 또는 'AI 실패, 규칙 판정만 적용')
// .env: SLACK_WEBHOOK_URL(없으면 화면 출력만), DEMO_URL(Slack 버튼이 여는 승인 화면 주소), AI_TIMEOUT_S(기본 180), PORT(기본 8787)
// 시험용 쿼리: /alertmanager?ai=off (AI 실패 흉내) · ?timeout_s=5 (짧은 시간 제한)
const http = require('http');
const fs = require('fs');
const path = require('path');
require('./lib/env.js').loadEnv();
const { episodeFromWebhook } = require('./lib/alertmanager.js');
const { triage } = require('./lib/agent.js');
const Slack = require('./lib/slack.js');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 8787);
const DEMO_URL = process.env.DEMO_URL || `http://localhost:${PORT}/`;
const AUDIT = path.join(ROOT, 'data', 'audit.jsonl');
const kstNow = () => new Date(Date.now() + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);

// 데이터 원천: 실제 회사라면 Prometheus·Jaeger·배포 시스템 API. 데모는 저장된 사례(dataset 라벨)
const cases = Object.fromEntries(fs.readdirSync(path.join(ROOT, 'data/cases')).filter((f) => f.startsWith('re2ob')).map((f) => [f.slice(0, -5), path.join(ROOT, 'data/cases', f)]));
const scenarios = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/scenarios.json')));
function loadDataset(id) {
  const sc = scenarios.find((s) => s.id === id);
  const file = cases[sc ? sc.base : id];
  return file ? { caseData: JSON.parse(fs.readFileSync(file)), scenario: sc || null } : null;
}

function audit(type, data) {
  const row = { at: new Date().toISOString(), at_kst: kstNow(), type, ...data };
  fs.appendFileSync(AUDIT, JSON.stringify(row) + '\n');
  console.log(`[${row.at_kst}] ${type}`, Object.entries(data).filter(([k]) => k !== 'message').map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' '));
  return row;
}

async function sendSlack(msg, epId, stage) {
  if (!msg) return;
  const url = process.env.SLACK_WEBHOOK_URL;
  if (!url) { audit('slack_skipped', { episode: epId, stage, reason: 'SLACK_WEBHOOK_URL 없음 (화면 출력만)', text: msg.text }); return; }
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(msg), signal: AbortSignal.timeout(10000) });
    const body = await r.text();
    audit(r.ok ? 'slack_sent' : 'slack_failed', { episode: epId, stage, status: r.status, ...(r.ok ? {} : { body: body.slice(0, 200) }), text: msg.text });
  } catch (e) { audit('slack_failed', { episode: epId, stage, error: e.message, text: msg.text }); }
}

async function handleWebhook(payload, q) {
  const { webhook, episode: ep } = episodeFromWebhook(payload, { loadDataset });
  audit('alert_received', { receiver: webhook.receiver, alerts: webhook.alerts.length, resolved: webhook.resolved.length, dataset: webhook.dataset, episode: ep && ep.id });
  if (!ep) return;
  const failClient = (msg) => () => { throw new Error(msg); };
  const opts = {
    timeoutMs: q.get('timeout_s') ? Number(q.get('timeout_s')) * 1000 : undefined,
    ...(q.get('ai') === 'off' ? { makeClient: failClient('AI 서버 연결 실패 (시험: ai=off)') } : {}),
    ...(!ep.hasData ? { makeClient: failClient('조회할 지표·로그 원천이 연결되지 않음 (dataset 라벨 없음)') } : {}),
  };
  if (opts.timeoutMs === undefined) delete opts.timeoutMs;
  await triage(ep, {
    ...opts,
    onRule: async (r) => {
      audit('rule_judged', { episode: ep.id, verdict: r.verdict, owner: r.owner, rule_ms: r.ruleMs, groups: r.groups.map((g) => `${g.service}:${g.alerts.length}`) });
      if (r.verdict === '무시') return; // 개발 환경·점검 테스트 알람은 Slack으로 보내지 않음 (감사 기록에만)
      await sendSlack(Slack.ruleMessage(ep, r), ep.id, 'rule');
    },
    onEvent: (call) => console.log('    AI 도구', call.name, JSON.stringify(call.input)),
    onAi: async (r) => {
      if (r.aiSkipped) return;
      if (r.aiFailed) audit('ai_failed', { episode: ep.id, kind: r.aiFailKind, error: r.aiError, ai_ms: r.aiElapsedMs, verdict_kept: r.verdict, owner_rule: r.owner });
      else audit('ai_judged', { episode: ep.id, verdict: r.verdict, root: r.root, owner: r.owner, action: r.action.type, ai_ms: r.elapsedMs, tool_calls: r.calls.length, model: r.model });
      await sendSlack(Slack.aiMessage(ep, r, { demoUrl: DEMO_URL }), ep.id, r.aiFailed ? 'ai_failed' : 'ai');
    },
  });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'POST' && u.pathname === '/alertmanager') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 5e6) req.destroy(); });
    req.on('end', () => {
      let payload;
      try { payload = JSON.parse(body); episodeFromWebhook(payload, { loadDataset }); }
      catch (e) { audit('alert_rejected', { error: e.message }); res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: e.message })); }
      // Alertmanager는 응답이 늦으면 다시 보내므로 바로 200을 주고, 판정은 뒤에서 진행
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, alerts: payload.alerts.length }));
      handleWebhook(payload, u.searchParams).catch((e) => audit('error', { error: e.message }));
    });
    return;
  }
  if (req.method === 'GET' && u.pathname === '/api/audit') {
    const rows = fs.existsSync(AUDIT) ? fs.readFileSync(AUDIT, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify(rows.slice(-200)));
  }
  // 데모 화면(정적 파일). .env 같은 숨김 파일과 프로젝트 밖 경로는 막음
  const rel = decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname);
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep) || rel.split('/').some((p) => p.startsWith('.')) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`알람 수신 서버: http://localhost:${PORT}  (Alertmanager 웹훅 주소: http://localhost:${PORT}/alertmanager)`);
    console.log(`Slack: ${process.env.SLACK_WEBHOOK_URL ? '연결됨' : '연결 안 됨 (.env에 SLACK_WEBHOOK_URL 넣으면 실제 전송)'} · AI 시간 제한 ${Number(process.env.AI_TIMEOUT_S || 180)}초 · 승인 화면 ${DEMO_URL}`);
  });
}
module.exports = { server, handleWebhook, loadDataset };
