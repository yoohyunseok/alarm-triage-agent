// data/live/*.json (실제 환경 실행 기록) → data/live.js (화면용, 필요한 것만)
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, '..', 'data', 'live');
const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort() : [];
const keep = (process.env.LIVE_RUNS || '').split(',').filter(Boolean);
const runs = files.map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f)))).filter((r) => !keep.length || keep.includes(r.id)).map((r) => ({
  id: r.id, scenario: r.scenario, title: r.title, choose: r.choose, recover_rule: r.recover_rule, baseline: r.baseline, inject_at: r.inject_at, summary: r.summary,
  events: r.events, minutes: r.minutes,
  buckets: r.buckets.map((b) => ({ from: b.from, p90: b.front_p90, err: b.front_err, n: b.n, checkout_p90: b.checkout_p90, cpu: b.cpu, replicas: b.replicas })),
  judged: r.judged, alerts: (r.episode || {}).alerts || [], deploys: ((r.episode || {}).meta || {}).deploys || [],
}));
fs.writeFileSync(path.join(__dirname, '..', 'data', 'live.js'), `// 자동 생성: node scripts/build_live.js\nwindow.LiveRuns = ${JSON.stringify(runs)};\n`);
console.log('실제 실행 기록', runs.length, '건 →', 'data/live.js');
