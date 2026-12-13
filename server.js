// 알람 수신 서버 + 온콜 웹사이트
//   node server.js            → http://localhost:8787
//   GET  /                    → 장애 목록 (?f=live|rcaeval|scenario)
//   GET  /incidents/:id       → 장애 상세 (Slack '자세히 보기'가 여는 주소)
//   GET  /verify              → 검증 결과 (evaluate.js로 계산)
//   GET/POST /login, POST /logout → 온콜 로그인 (ONCALL_PASSWORD) · 공개 데모에서는 심사용 로그인 (모의 승인만)
//   POST /api/incidents/:id/decision → 웹 승인·다른 조치·거절 (로그인한 온콜만)
//   POST /slack/actions       ← Slack 앱 Interactivity 주소 (선택). Slack에서는 조치를 승인하지 않으므로 요청이 와도 실행 없이 안내만 함
//   POST /alertmanager        ← Alertmanager webhook_config의 url로 이 주소를 넣으면 된다
//   POST /api/live-samples    ← 감시기(live/watch.js)가 처리 중인 장애의 측정값을 30초마다 보냄 (회복 그래프용)
//   GET  /api/audit           → 감사 기록
//   GET  /index.html          → 이전 데모 화면
// 순서: 알람 수신 → 규칙 판정 즉시 → Slack 1차 알림 → AI 조사(시간 제한) → 같은 메시지에 AI 결과 덧붙임
//       → Slack '자세히 보기'로 웹 상세 화면 → 영향·근거·위험·권한 확인 후 승인 (먼저 누른 한 명만 적용) → Slack에는 상태만 알림
// .env: PUBLIC_BASE_URL, TRUST_PROXY(프록시 뒤면 1), ONCALL_PASSWORD, SESSION_SECRET, SLACK_BOT_TOKEN·SLACK_CHANNEL(또는 SLACK_WEBHOOK_URL), SLACK_SIGNING_SECRET, AI_TIMEOUT_S, PORT
// 시험용 쿼리: /alertmanager?ai=off (AI 실패 흉내) · ?timeout_s=5 (짧은 시간 제한)
const http = require('http');
const fs = require('fs');
const path = require('path');
require('./lib/env.js').loadEnv();
const { episodeFromWebhook } = require('./lib/alertmanager.js');
const { triage } = require('./lib/agent.js');
const { makeStore } = require('./lib/store.js');
const { makeAuth } = require('./lib/auth.js');
const { makeSlackClient, verifyRequest } = require('./lib/slack-client.js');
const { makeFlow } = require('./lib/incident-flow.js');
const Model = require('./web/model.js');
const Pages = require('./web/pages.js');

const ROOT = __dirname;
// 공개 데모(PUBLIC_DEMO=1)의 심사용 계정: 실제 조치 없이 화면에서 모의 승인만 해 보는 계정.
// 비밀번호는 Git에 두지 않고 scrypt 해시만 둔다 (JUDGE_PASSWORD_HASH로 바꿀 수 있음, 형식 salt:hex)
const JUDGE = process.env.PUBLIC_DEMO === '1';
const JUDGE_HASH = process.env.JUDGE_PASSWORD_HASH || '721fcdb1beb4a3fd9334b52eb124e1d7:0e87b9ef9e57abee5d2f3fe80b76b16e47d1f5262ba3f26019053fa16b2dbbf8';
function judgeVerify(pw) {
  const crypto = require('crypto');
  const [salt, hex] = JUDGE_HASH.split(':');
  const want = Buffer.from(hex, 'hex'), got = crypto.scryptSync(pw, salt, want.length);
  return crypto.timingSafeEqual(want, got);
}
const PORT = Number(process.env.PORT || 8787);
const kstNow = () => new Date(Date.now() + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);

// 데이터 원천: 실제 회사라면 Prometheus·Jaeger·배포 시스템 API. 데모는 저장된 사례(dataset 라벨)
const cases = Object.fromEntries(fs.readdirSync(path.join(ROOT, 'data/cases')).filter((f) => f.startsWith('re2ob')).map((f) => [f.slice(0, -5), path.join(ROOT, 'data/cases', f)]));
const scenarios = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/scenarios.json')));
function loadDataset(id) {
  // 실제 환경 감시기(live/watch.js)가 알람과 함께 남긴 지표·트레이스·로그·배포 기록 스냅숏
  if (/^live_watch_[0-9A-Za-z_]+$/.test(String(id))) {
    const f = path.join(ROOT, 'data', 'state', 'live_now', id + '.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : null;
  }
  const sc = scenarios.find((s) => s.id === id);
  const file = cases[sc ? sc.base : id];
  return file ? { caseData: JSON.parse(fs.readFileSync(file)), scenario: sc || null } : null;
}

// 바깥 일(Slack, 조치 실행, 회복 확인, 저장 위치)은 바꿔 끼울 수 있게 받는다. 테스트는 가짜를 넣는다.
function createApp({
  stateFile = path.join(ROOT, 'data', 'state', 'incidents.json'),
  auditFile = path.join(ROOT, 'data', 'audit.jsonl'),
  baseUrl = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`,
  slack = makeSlackClient(),
  execute = (type, svc) => require('./live/ops.js').execute(type, svc),
  plan = (type, svc) => require('./live/ops.js').plan(type, svc), // 실행 없이 명령 문자열만 (승인 전 확인용)
  watchRecovery = (o) => require('./live/recovery.js').watch(o),
  judge = JUDGE,
  auth = makeAuth({ secure: /^https:/.test(process.env.PUBLIC_BASE_URL || ''), ...(judge ? { password: '', verify: judgeVerify } : {}) }),
  slackSecret = process.env.SLACK_SIGNING_SECRET,
  trustProxy = process.env.TRUST_PROXY === '1', // Caddy 같은 프록시 뒤에서만 켬: X-Forwarded-For 첫 주소를 접속 IP로 (로그인 실패 제한용)
  quiet = false,
} = {}) {
  const store = makeStore(stateFile);
  function audit(type, data) {
    const row = { at: new Date().toISOString(), at_kst: kstNow(), type, ...data };
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    fs.appendFileSync(auditFile, JSON.stringify(row) + '\n');
    if (!quiet) console.log(`[${row.at_kst}] ${type}`, Object.entries(data).filter(([k]) => k !== 'message').map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' '));
    return row;
  }
  const flow = makeFlow({ store, slack, execute, watchRecovery, audit, baseUrl });

  async function handleWebhook(payload, q = new URLSearchParams()) {
    const { webhook, episode: ep } = episodeFromWebhook(payload, { loadDataset });
    audit('alert_received', { receiver: webhook.receiver, alerts: webhook.alerts.length, resolved: webhook.resolved.length, dataset: webhook.dataset, episode: ep && ep.id });
    if (!ep) return null;
    const failClient = (msg) => () => { throw new Error(msg); };
    const opts = {
      ...(q.get('timeout_s') ? { timeoutMs: Number(q.get('timeout_s')) * 1000 } : {}),
      ...(q.get('ai') === 'off' ? { makeClient: failClient('AI 서버 연결 실패 (시험: ai=off)') } : {}),
      ...(!ep.hasData ? { makeClient: failClient('조회할 지표·로그 원천이 연결되지 않음 (dataset 라벨 없음)') } : {}),
    };
    let incId = null;
    await triage(ep, {
      ...opts,
      onRule: async (r) => {
        audit('rule_judged', { episode: ep.id, verdict: r.verdict, owner: r.owner, rule_ms: r.ruleMs, groups: r.groups.map((g) => `${g.service}:${g.alerts.length}`) });
        if (r.verdict === '무시') return; // 개발 환경·점검 테스트 알람은 Slack으로 보내지 않음 (감사 기록에만)
        incId = (await flow.onRule(ep, r, { dataset: webhook.dataset })).id;
        audit('incident_created', { incident: incId, url: flow.detailUrl(incId) });
      },
      onEvent: (call) => { if (!quiet) console.log('    AI 도구', call.name, JSON.stringify(call.input)); },
      onAi: async (r) => {
        if (r.aiSkipped || !incId) return;
        if (r.aiFailed) audit('ai_failed', { episode: ep.id, incident: incId, kind: r.aiFailKind, error: r.aiError, ai_ms: r.aiElapsedMs, verdict_kept: r.verdict, owner_rule: r.owner });
        else audit('ai_judged', { episode: ep.id, incident: incId, verdict: r.verdict, root: r.root, owner: r.owner, action: r.action.type, ai_ms: r.elapsedMs, tool_calls: r.calls.length, model: r.model });
        await flow.onAi(incId, r);
      },
    });
    return incId;
  }

  const send = (res, status, body, type = 'text/html; charset=utf-8', headers = {}) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers }); res.end(body); };
  const json = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
  const readBody = (req, max = 5e6) => new Promise((ok, fail) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > max) { fail(new Error('too large')); req.destroy(); } }); req.on('end', () => ok(b)); req.on('error', fail); });
  const ipOf = (req) => (trustProxy && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress || '');
  const sameOrigin = (req) => !req.headers.origin || new URL(req.headers.origin).host === req.headers.host;
  const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)/.test(n) ? n : '/');

  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      const user = auth.session(req);
      const page = { user, authEnabled: auth.enabled, judge };

      if (req.method === 'POST' && u.pathname === '/alertmanager') {
        // 공개 데모(PUBLIC_DEMO=1): 아무나 알람을 넣지 못하게 막고, 저장된 기록 재생만 보여 준다
        if (process.env.PUBLIC_DEMO === '1') return json(res, 403, { ok: false, error: '공개 데모에서는 알람을 받지 않음 (기록 재생 전용)' });
        let payload;
        try { payload = JSON.parse(await readBody(req)); episodeFromWebhook(payload, { loadDataset }); }
        catch (e) { audit('alert_rejected', { error: e.message }); return json(res, 400, { ok: false, error: e.message }); }
        // Alertmanager는 응답이 늦으면 다시 보내므로 바로 200을 주고, 판정은 뒤에서 진행
        json(res, 200, { ok: true, alerts: payload.alerts.length });
        handleWebhook(payload, u.searchParams).catch((e) => audit('error', { error: e.message }));
        return;
      }
      // 감시기가 장애를 보낸 뒤에도 30초마다 보내는 사용자 응답 측정값 (그래프용. 판정·Slack에는 안 씀). /alertmanager와 같은 수준으로 받음
      if (req.method === 'POST' && u.pathname === '/api/live-samples') {
        if (process.env.PUBLIC_DEMO === '1') return json(res, 403, { ok: false, error: '공개 데모에서는 받지 않음' });
        let b; try { b = JSON.parse(await readBody(req, 1e4)); } catch { return json(res, 400, { ok: false, error: 'JSON 형식 아님' }); }
        const at = Number(b.at), p90 = Number(b.p90_ms);
        if (!b.dataset || !Number.isFinite(at) || !Number.isFinite(p90)) return json(res, 400, { ok: false, error: 'dataset·at·p90_ms 필요' });
        const inc = store.list().find((x) => x.dataset === b.dataset && !x.recoveredAt);
        if (!inc) return json(res, 404, { ok: false, error: '처리 중인 장애 없음' });
        store.update(inc.id, (x) => { x.liveSamples = (x.liveSamples || []).filter((s) => s.at !== at).concat({ at, p90_ms: p90, err_pct: Number(b.err_pct) || 0 }).slice(-500); });
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && u.pathname === '/api/audit') {
        const rows = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
        return json(res, 200, rows.slice(-200));
      }
      // ── 화면 ──
      if (req.method === 'GET' && u.pathname === '/') {
        const f = ['live', 'rcaeval', 'scenario'].includes(u.searchParams.get('f')) ? u.searchParams.get('f') : 'live';
        return send(res, 200, Pages.listPage({ data: Model.listData(store, f), filter: f, ...page }));
      }
      if (req.method === 'GET' && u.pathname === '/verify') return send(res, 200, Pages.verifyPage({ data: Model.verifyData(), ...page }));
      const m = u.pathname.match(/^\/incidents\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const vm = Model.detail(store, decodeURIComponent(m[1]));
        if (!vm) return send(res, 404, Pages.listPage({ data: Model.listData(store, 'live'), filter: 'live', ...page }).replace('<h1>장애 목록</h1>', '<h1>없는 장애</h1>'));
        const real = !judge && !!user && vm.source === 'server'; // 심사용 계정은 언제나 모의 실행
        if (vm.source === 'server') {
          if (user) { flow.viewed(vm.id, user.name); vm.timeline = Model.detail(store, vm.id).timeline; } // 조회 기록은 로그인한 온콜만
          if (vm.action) vm.action.commands = Object.fromEntries(vm.action.allowed.map((t) => { const ran = vm.phase !== 'pending' && vm.action.actions.filter((x) => x.type === t && x.command).pop(); if (ran) return [t, ran.command]; try { const p = plan(t, vm.action.svc); return [t, p.command || p.note]; } catch (e) { return [t, `명령 확인 실패: ${e.message}`]; } }));
        }
        return send(res, 200, Pages.detailPage({ vm, real, ...page }));
      }
      // ── 로그인 ──
      if (u.pathname === '/login' && req.method === 'GET') return send(res, 200, Pages.loginPage({ next: safeNext(u.searchParams.get('next')), ...page }));
      if (u.pathname === '/login' && req.method === 'POST') {
        if (!sameOrigin(req)) return send(res, 403, 'forbidden', 'text/plain');
        const f = new URLSearchParams(await readBody(req, 1e4));
        const r = auth.login({ name: f.get('name'), password: f.get('password') }, ipOf(req));
        audit(r.ok ? 'login' : 'login_failed', { name: r.ok ? r.name : String(f.get('name') || '').slice(0, 20), ...(r.ok ? {} : { reason: r.error }) }); // /api/audit가 공개라 IP는 남기지 않음
        if (!r.ok) return send(res, r.status, Pages.loginPage({ error: r.error, next: safeNext(f.get('next')), ...page }));
        return send(res, 303, '', 'text/plain', { Location: safeNext(f.get('next')), 'Set-Cookie': r.cookie });
      }
      if (u.pathname === '/logout' && req.method === 'POST') return send(res, 303, '', 'text/plain', { Location: '/', 'Set-Cookie': auth.logoutCookie() });
      // ── 웹 결정 (로그인한 온콜만) ──
      const dm = u.pathname.match(/^\/api\/incidents\/([^/]+)\/decision$/);
      if (req.method === 'POST' && dm) {
        if (!sameOrigin(req)) return json(res, 403, { ok: false, error: '다른 사이트에서 온 요청' });
        if (judge) return json(res, 403, { ok: false, error: '공개 데모에서는 실제 조치 없음 (심사용 계정은 화면에서 모의 실행만)' });
        if (!user) return json(res, 401, { ok: false, error: '온콜 로그인 필요 (로그인하지 않으면 데모 모드)' });
        let b; try { b = JSON.parse(await readBody(req, 1e4)); } catch { return json(res, 400, { ok: false, error: 'JSON 형식 아님' }); }
        const r = await flow.decide(decodeURIComponent(dm[1]), { choice: b.choice, action: b.action, step: b.step, by: user.name, via: '웹' });
        return json(res, r.ok ? 200 : r.status, r);
      }
      const im = u.pathname.match(/^\/api\/incidents\/([^/]+)$/);
      if (req.method === 'GET' && im) {
        const inc = store.get(decodeURIComponent(im[1]));
        return inc ? json(res, 200, { id: inc.id, phase: inc.phase, step: inc.step, decision: inc.decision }) : json(res, 404, { ok: false });
      }
      // ── Slack Interactivity (선택) ──
      // Slack은 알림·진입점만. 링크 버튼 클릭 확인이나 예전 메시지의 승인 버튼 요청이 와도 아무 조치도 실행하지 않는다.
      if (req.method === 'POST' && u.pathname === '/slack/actions') {
        const raw = await readBody(req, 1e6);
        if (!verifyRequest({ headers: req.headers, body: raw, secret: slackSecret })) { audit('slack_rejected', { reason: '서명 확인 실패' }); return send(res, 401, 'bad signature', 'text/plain'); }
        let p; try { p = JSON.parse(new URLSearchParams(raw).get('payload')); } catch { return send(res, 400, 'bad payload', 'text/plain'); }
        send(res, 200, '', 'text/plain'); // Slack은 3초 안에 응답을 받아야 해서 먼저 200
        const act = (p.actions || [])[0];
        if (!act || act.action_id === 'open_detail') return; // 링크 버튼: Slack이 브라우저로 상세 화면을 열어 줌
        const by = String((p.user && (p.user.name || p.user.username || p.user.id)) || 'Slack 사용자').slice(0, 40);
        const id = String(act.value || '').split('|')[0];
        audit('slack_action_ignored', { incident: id || null, by, action_id: act.action_id });
        if (id && store.get(id)) store.appendAudit(id, { type: 'slack_ignored', by, text: `${by} Slack 버튼 요청 무시 (Slack에서는 조치 승인 안 함)` });
        if (p.response_url) slack.notify(p.response_url, `Slack에서는 조치를 승인하지 않음. '자세히 보기'에서 영향·근거·위험·권한 확인 후 승인${id && store.get(id) ? `: ${flow.detailUrl(id)}` : ''}`).catch((e) => audit('slack_failed', { stage: 'notify', error: e.message }));
        return;
      }
      // ── 정적 파일 (이전 데모 화면, web/site.*). 숨김 파일·상태 파일·프로젝트 밖 경로는 막음 ──
      const rel = decodeURIComponent(u.pathname);
      const file = path.join(ROOT, rel);
      if (req.method !== 'GET' || !file.startsWith(ROOT + path.sep) || rel.split('/').some((x) => x.startsWith('.')) || /^\/data\/(state|audit)/.test(rel) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'not found', 'text/plain');
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      audit('error', { error: e.message, url: req.url });
      if (!res.headersSent) send(res, 500, '서버 오류', 'text/plain; charset=utf-8');
    }
  });
  return { server, handleWebhook, flow, store, audit, auth };
}

if (require.main === module) {
  const app = createApp();
  app.server.listen(PORT, () => {
    const base = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;
    console.log(`온콜 웹사이트·알람 수신 서버: ${base}  (Alertmanager 웹훅 주소: ${base}/alertmanager)`);
    console.log(`Slack: ${makeSlackClient().mode === 'bot' ? '봇 토큰 (메시지 고치기·스레드 답글 가능)' : makeSlackClient().mode === 'webhook' ? '웹훅 (보내기만)' : '연결 안 됨 (화면 출력만)'} · Slack Interactivity(선택): ${process.env.SLACK_SIGNING_SECRET ? `${base}/slack/actions` : '꺼짐'} · 온콜 로그인: ${JUDGE ? '심사용 계정 (모의 실행만)' : app.auth.enabled ? '켜짐' : '꺼짐 (ONCALL_PASSWORD 없음)'} · AI 시간 제한 ${Number(process.env.AI_TIMEOUT_S || 180)}초`);
  });
}
module.exports = { createApp, loadDataset };
