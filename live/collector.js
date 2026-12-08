// 실제 환경 수집기: 부하 발생(가짜 사용자) + 30초 단위 지표 수집(Jaeger 트레이스, docker stats, docker logs)
// 결과는 RE2 사례와 같은 모양(services / traces / edges / logs)으로 쌓아서, 기존 판정·에이전트 코드를 그대로 쓴다.
const { execFile } = require('child_process');
const util = require('util');
const run = util.promisify(execFile);

const FRONT = process.env.FRONTEND_URL || 'http://localhost:8080';
const JAEGER = process.env.JAEGER_URL || 'http://localhost:16686';
const PROJECT = 'boutique';
const BUCKET_S = 30;
const LAG_S = 20; // 트레이스가 Jaeger에 도착할 때까지 기다리는 시간
const SERVICES = ['frontend', 'checkoutservice', 'cartservice', 'productcatalogservice', 'currencyservice', 'paymentservice', 'shippingservice', 'emailservice', 'redis-cart'];
const RPC2SVC = { CartService: 'cartservice', ShippingService: 'shippingservice', ProductCatalogService: 'productcatalogservice', CurrencyService: 'currencyservice', PaymentService: 'paymentservice', EmailService: 'emailservice', CheckoutService: 'checkoutservice', RecommendationService: 'recommendationservice', AdService: 'adservice' };
const PRODUCTS = ['OLJCESPC7Z', '66VCHSJNUP', '1YMWWN1N4O', 'L9ECAV7KIM', '2ZYFJ3GM2N', '0PUK6V6EV0', 'LS4PSXUNUM', '9SIQT8TOJO', '6E92ZMYYFZ'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (arr, p) => { if (!arr.length) return null; const b = [...arr].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(p * b.length))]; };
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

// ── 부하 발생기: 가짜 사용자 여러 명이 둘러보기 → 장바구니 → 주문을 반복 ──
class LoadGen {
  constructor({ users = 6, think = 300 } = {}) { this.users = users; this.think = think; this.samples = []; this.running = false; }
  async req(user, kind, path, opt = {}) {
    const t = Date.now();
    let status = 0;
    try {
      const res = await fetch(FRONT + path, { redirect: 'manual', signal: AbortSignal.timeout(15000), ...opt, headers: { ...(opt.headers || {}), cookie: user.cookie || '' } });
      status = res.status;
      const sc = res.headers.get('set-cookie');
      if (sc) { const m = sc.match(/shop_session-id=[^;]+/); if (m) user.cookie = m[0]; }
      await res.arrayBuffer();
    } catch { status = 599; }
    this.samples.push({ t, ms: Date.now() - t, status, kind });
  }
  async user(id) {
    const u = { id, cookie: '' };
    const form = (o) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
    while (this.running && id < this.users) {
      const p = PRODUCTS[Math.floor(Math.random() * PRODUCTS.length)];
      await this.req(u, 'home', '/');
      await sleep(this.think);
      await this.req(u, 'product', '/product/' + p);
      await sleep(this.think);
      await this.req(u, 'add_to_cart', '/cart', form({ product_id: p, quantity: '1' }));
      await sleep(this.think);
      await this.req(u, 'view_cart', '/cart');
      await sleep(this.think);
      await this.req(u, 'checkout', '/cart/checkout', form({ email: 'someone@example.com', street_address: '1600 Amphitheatre Parkway', zip_code: '94043', city: 'Mountain View', state: 'CA', country: 'United States', credit_card_number: '4432801561520454', credit_card_expiration_month: '1', credit_card_expiration_year: '2039', credit_card_cvv: '672' }));
      await sleep(this.think * 2);
    }
  }
  start() { this.running = true; for (let i = 0; i < this.users; i++) this.user(i); }
  // 가짜 사용자 수 바꾸기 (트래픽 급증 재현)
  setUsers(n) { const old = this.users; this.users = n; if (this.running) for (let i = old; i < n; i++) this.user(i); }
  stop() { this.running = false; }
  take(from, to) { const out = this.samples.filter((s) => s.t >= from && s.t < to); this.samples = this.samples.filter((s) => s.t >= to); return out; }
}

// ── Jaeger 트레이스 → 서비스별 서버 지연, 호출 관계(edge) ──
async function traces(fromMs, toMs) {
  // checkout은 환율 변환을 부를 때 트레이스 연결을 끊는다(원본 코드가 context.TODO() 사용). 그래서 checkout에서 시작한 트레이스도 따로 가져온다.
  const j = { data: [] }, seen = new Set();
  for (const svc of ['frontend', 'checkoutservice']) {
    const url = `${JAEGER}/api/traces?service=${svc}&start=${fromMs * 1000}&end=${toMs * 1000}&limit=8000`;
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
    for (const tr of (await res.json()).data || []) if (!seen.has(tr.traceID)) { seen.add(tr.traceID); j.data.push(tr); }
  }
  const server = {}, edges = {};
  const tag = (s, k) => { const x = (s.tags || []).find((t) => t.key === k); return x ? x.value : undefined; };
  const isErr = (s) => tag(s, 'error') === true || tag(s, 'otel.status_code') === 'ERROR' || (tag(s, 'rpc.grpc.status_code') != null && tag(s, 'rpc.grpc.status_code') !== 0) || (tag(s, 'http.status_code') >= 500) || (tag(s, 'http.response.status_code') >= 500);
  for (const tr of j.data || []) {
    const svcOf = (s) => tr.processes[s.processID].serviceName;
    const byId = Object.fromEntries(tr.spans.map((s) => [s.spanID, s]));
    const children = {};
    for (const s of tr.spans) for (const r of s.references || []) if (r.refType === 'CHILD_OF') (children[r.spanID] = children[r.spanID] || []).push(s);
    for (const s of tr.spans) {
      const kind = tag(s, 'span.kind'), svc = svcOf(s);
      if (s.startTime / 1000 < fromMs || s.startTime / 1000 >= toMs) continue;
      if (kind === 'server') { const a = (server[svc] = server[svc] || { d: [], err: 0 }); a.d.push(s.duration / 1000); if (isErr(s)) a.err++; }
      if (kind === 'client') {
        const ch = (children[s.spanID] || []).find((c) => svcOf(c) !== svc);
        let to = ch ? svcOf(ch) : null;
        if (!to) { const rs = tag(s, 'rpc.service') || (s.operationName.match(/([A-Za-z]+Service)\//) || [])[1] || ''; to = RPC2SVC[rs.split('.').pop()] || null; }
        if (!to || to === svc) continue;
        const k = svc + '>' + to, e = (edges[k] = edges[k] || { d: [], err: 0 });
        e.d.push(s.duration / 1000); if (isErr(s)) e.err++;
      }
    }
  }
  return { server, edges };
}

const LIMITS = {};
async function dockerStats() {
  const { stdout } = await run('docker', ['stats', '--no-stream', '--format', '{{json .}}']);
  const out = {};
  for (const line of stdout.trim().split('\n')) {
    if (!line) continue;
    const s = JSON.parse(line); const m = s.Name.match(new RegExp(`^${PROJECT}-(.+)-\\d+$`)); if (!m) continue;
    const mem = s.MemUsage.split('/')[0].trim(); const num = parseFloat(mem);
    const mb = /GiB/.test(mem) ? num * 1024 : /KiB/.test(mem) ? num / 1024 : num;
    const svc = m[1];
    if (svc === 'jaeger' || svc === 'currency-lb') continue; // 모니터링 도구·부하 분산기 자체는 감시 대상 아님
    const o = (out[svc] = out[svc] || { cpu: 0, mem_mb: 0, replicas: 0, cpu_limit: 0 });
    o.cpu += parseFloat(s.CPUPerc); o.mem_mb += mb; o.replicas++;
    if (!(s.ID in LIMITS)) { try { const { stdout: n } = await run('docker', ['inspect', '-f', '{{.HostConfig.NanoCpus}}', s.ID]); LIMITS[s.ID] = (+n.trim() || 0) / 1e7; } catch { LIMITS[s.ID] = 0; } }
    o.cpu_limit += LIMITS[s.ID]; // 컨테이너 CPU 한도 (%, 1코어 = 100). 0이면 한도 없음
  }
  return out;
}

async function containersOf(svc) {
  const { stdout } = await run('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', `label=com.docker.compose.service=${svc}`]);
  return stdout.trim().split('\n').filter(Boolean);
}
async function dockerLogs(svc, fromMs, toMs) {
  const lines = [];
  for (const id of await containersOf(svc)) {
    try {
      const { stdout, stderr } = await run('docker', ['logs', '--since', new Date(fromMs).toISOString(), '--until', new Date(toMs).toISOString(), id], { maxBuffer: 64 << 20 });
      lines.push(...(stdout + stderr).split('\n').filter(Boolean));
    } catch { /* 컨테이너가 바뀌는 중 */ }
  }
  const msg = (l) => { try { const j = JSON.parse(l); return { text: j.message || j.msg || l, lvl: String(j.severity || j.level || '').toLowerCase() }; } catch { return { text: l, lvl: /error|fail|exception/i.test(l) ? 'error' : '' }; } };
  const parsed = lines.map(msg);
  const errs = parsed.filter((p) => /error|warn|fatal/.test(p.lvl)).map((p) => p.text.slice(0, 200));
  const tmpl = {};
  for (const p of parsed) { const k = p.text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '<id>').replace(/"[^"]*"/g, '"…"').replace(/\d+(\.\d+)?/g, 'N').slice(0, 120); tmpl[k] = (tmpl[k] || 0) + 1; }
  return { count: lines.length, errors: errs, templates: tmpl };
}

// ── 30초 단위 수집 루프 ──
class Collector {
  constructor({ users = 6 } = {}) { this.load = new LoadGen({ users }); this.buckets = []; this.running = false; this.listeners = []; }
  onBucket(f) { this.listeners.push(f); }
  async start() {
    this.load.start();
    this.running = true;
    this.t0 = Math.ceil(Date.now() / (BUCKET_S * 1000)) * BUCKET_S * 1000; // 다음 30초 경계부터
    this.loop();
  }
  stop() { this.running = false; this.load.stop(); }
  async loop() {
    let i = 0;
    while (this.running) {
      const from = this.t0 + i * BUCKET_S * 1000, to = from + BUCKET_S * 1000;
      const wait = to + LAG_S * 1000 - Date.now();
      // docker stats는 구간이 끝나기 직전에 찍는다
      if (to - Date.now() > 3000) await sleep(to - Date.now() - 3000);
      if (!this.running) break;
      const stats = await dockerStats().catch(() => ({}));
      const rest = to + LAG_S * 1000 - Date.now(); if (rest > 0) await sleep(rest);
      const client = this.load.take(from, to);
      const tr = await traces(from, to).catch((e) => ({ server: {}, edges: {}, error: e.message }));
      const logs = {};
      for (const s of SERVICES) logs[s] = await dockerLogs(s, from, to).catch(() => ({ count: 0, errors: [], templates: {} }));
      const b = { i, from, to, stats, logs, server: {}, edges: {}, client: {} };
      for (const [s, a] of Object.entries(tr.server)) b.server[s] = { calls: a.d.length, p50_ms: r2(q(a.d, 0.5)), p90_ms: r2(q(a.d, 0.9)), err_pct: r2((100 * a.err) / a.d.length) };
      for (const [k, a] of Object.entries(tr.edges)) b.edges[k] = { calls: a.d.length, p90_ms: r2(q(a.d, 0.9)), err_pct: r2((100 * a.err) / a.d.length) };
      const all = client.map((c) => c.ms), e5 = client.filter((c) => c.status >= 500).length;
      b.client.all = { n: client.length, p50_ms: r2(q(all, 0.5)), p90_ms: r2(q(all, 0.9)), err_pct: client.length ? r2((100 * e5) / client.length) : null };
      for (const kind of ['home', 'product', 'add_to_cart', 'view_cart', 'checkout']) {
        const c = client.filter((x) => x.kind === kind);
        b.client[kind] = { n: c.length, p90_ms: r2(q(c.map((x) => x.ms), 0.9)), err_pct: c.length ? r2((100 * c.filter((x) => x.status >= 500).length) / c.length) : null };
      }
      this.buckets.push(b);
      for (const f of this.listeners) Promise.resolve().then(() => f(b, this)).catch((e) => console.error('listener', e)); // 조사·조치가 오래 걸려도 수집은 멈추지 않음
      i++;
    }
  }
}

// ── 수집한 구간들 → RE2 사례 모양 (기존 re2.js·core.js가 그대로 읽음) ──
const SVC_KEY = { 'redis-cart': 'redis' };
function toCase(buckets, { id, injectMs, label }) {
  const n = buckets.length, t0 = Math.round(buckets[0].from / 1000);
  const services = {}, traces = {}, logs = {};
  const names = new Set();
  for (const b of buckets) { Object.keys(b.stats).forEach((s) => names.add(s)); Object.keys(b.server).forEach((s) => names.add(s)); }
  for (const raw of names) {
    const s = SVC_KEY[raw] || raw;
    const m = (services[s] = { cpu: [], mem_mb: [], rps: [], p90_ms: [], replicas: [] });
    let lastLimit = null;
    for (const b of buckets) {
      const st = b.stats[raw], sv = b.server[raw];
      m.cpu.push(st ? r2(st.cpu) : null); if (st && st.cpu_limit) m.cpu_limit = r2(st.cpu_limit); m.mem_mb.push(st ? r2(st.mem_mb) : null); m.replicas.push(st ? st.replicas : null);
      if (s === 'frontend') { m.p90_ms.push(b.client.all.p90_ms); m.rps.push(r2(b.client.all.n / BUCKET_S)); }
      else {
        // 트레이스를 안 남기는 서비스(cart, shipping)는 호출한 쪽에서 잰 지연으로 대신
        const inc = Object.entries(b.edges).filter(([k]) => k.endsWith('>' + raw)).map(([, e]) => e);
        const p = sv ? sv.p90_ms : inc.length ? Math.max(...inc.map((e) => e.p90_ms)) : null;
        const calls = sv ? sv.calls : inc.reduce((a, e) => a + e.calls, 0);
        m.p90_ms.push(p); m.rps.push(calls ? r2(calls / BUCKET_S) : null);
      }
    }
    if (m.p90_ms.every((x) => x == null)) delete m.p90_ms;
    const tr = { calls: [], err_pct: [], p90_ms: [] };
    for (const b of buckets) {
      if (s === 'frontend') { tr.calls.push(b.client.all.n); tr.err_pct.push(b.client.all.err_pct); tr.p90_ms.push(b.client.all.p90_ms); continue; }
      const sv = b.server[raw];
      const inc = Object.entries(b.edges).filter(([k]) => k.endsWith('>' + raw)).map(([, e]) => e);
      if (sv) { tr.calls.push(sv.calls); tr.err_pct.push(sv.err_pct); tr.p90_ms.push(sv.p90_ms); }
      else if (inc.length) { const c = inc.reduce((a, e) => a + e.calls, 0); tr.calls.push(c); tr.err_pct.push(r2(inc.reduce((a, e) => a + (e.err_pct * e.calls) / 100, 0) * 100 / c)); tr.p90_ms.push(Math.max(...inc.map((e) => e.p90_ms))); }
      else { tr.calls.push(null); tr.err_pct.push(null); tr.p90_ms.push(null); }
    }
    if (tr.calls.some((x) => x != null) && raw !== 'redis-cart') traces[s] = tr;
    // 로그
    const pre = buckets.filter((b) => b.to <= injectMs), post = buckets.filter((b) => b.from >= injectMs);
    const per = (bs) => { const o = {}; for (const b of bs) for (const [k, v] of Object.entries((b.logs[raw] || {}).templates || {})) o[k] = (o[k] || 0) + v; return o; };
    const a = per(pre), z = per(post), mins = (bs) => Math.max(0.5, (bs.length * BUCKET_S) / 60);
    const changes = [...new Set([...Object.keys(a), ...Object.keys(z)])].map((k) => ({ template: k, per_min_before: r2((a[k] || 0) / mins(pre)), per_min_after: r2((z[k] || 0) / mins(post)) }))
      .sort((x, y) => Math.abs(y.per_min_after - y.per_min_before) - Math.abs(x.per_min_after - x.per_min_before)).slice(0, 6);
    const errs = [...new Set(post.flatMap((b) => (b.logs[raw] || {}).errors || []))].slice(-8);
    logs[s] = { count: buckets.map((b) => (b.logs[raw] || {}).count || 0), template_changes: changes, error_lines: errs };
  }
  // 호출 관계: 장애 전/후 p90
  const edges = [];
  const keys = new Set(buckets.flatMap((b) => Object.keys(b.edges)));
  const med = (a) => q(a.filter((x) => x != null), 0.5);
  for (const k of keys) {
    const [from, to] = k.split('>');
    const pre = buckets.filter((b) => b.to <= injectMs).map((b) => b.edges[k]).filter(Boolean);
    const post = buckets.filter((b) => b.from >= injectMs).map((b) => b.edges[k]).filter(Boolean);
    edges.push({ from, to: SVC_KEY[to] || to, calls: [...pre, ...post].reduce((a, e) => a + e.calls, 0), p90_ms_before: r2(med(pre.map((e) => e.p90_ms))), p90_ms_after: r2(med(post.map((e) => e.p90_ms))), err_pct_after: r2(med(post.map((e) => e.err_pct))) });
  }
  return { id, system: 'online-boutique', source: '실제 환경 (docker compose, 직접 실행)', label, inject_time: Math.round(injectMs / 1000), t0, bucket_s: BUCKET_S, n, services, traces, edges, logs };
}

module.exports = { Collector, LoadGen, toCase, containersOf, BUCKET_S, PROJECT, sleep };
