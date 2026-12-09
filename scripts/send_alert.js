// Alertmanager 흉내: 저장된 사례의 알람을 Alertmanager 웹훅 JSON으로 만들어 알람 수신 서버로 보낸다.
//   node scripts/send_alert.js S1_deploy_rollback                 → http://localhost:8787/alertmanager 로 전송
//   node scripts/send_alert.js S8_unrelated_deploy --ai-off        → AI 실패 상황 시험 (규칙 판정만 적용되는지)
//   node scripts/send_alert.js S1_deploy_rollback --timeout 5      → AI 시간 제한 5초로 시험
//   node scripts/send_alert.js S1_deploy_rollback --print          → 보내지 않고 JSON만 출력
//   --url http://다른주소/alertmanager
const fs = require('fs');
const path = require('path');
const Core = require('../core.js');
const { toWebhook } = require('../lib/alertmanager.js');
const { loadDataset } = require('../server.js');

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const id = args.find((a, i) => !a.startsWith('--') && !['--url', '--timeout'].includes(args[i - 1]));
if (!id) {
  const list = [...JSON.parse(fs.readFileSync(path.join(__dirname, '../data/scenarios.json'))).map((s) => s.id), '(또는 re2ob_... 사례 id)'];
  console.log('사용: node scripts/send_alert.js <사례 id> [--ai-off] [--timeout 초] [--print]\n사례:', list.join(', '));
  process.exit(1);
}
const ds = loadDataset(id);
if (!ds) { console.error('없는 사례: ' + id); process.exit(1); }
const ep = Core.buildEpisode(ds.caseData, ds.scenario);
const payload = toWebhook(ep.alerts, { dataset: id });
if (args.includes('--print')) { console.log(JSON.stringify(payload, null, 2)); process.exit(0); }

const q = new URLSearchParams();
if (args.includes('--ai-off')) q.set('ai', 'off');
if (opt('--timeout')) q.set('timeout_s', opt('--timeout'));
const url = (opt('--url') || 'http://localhost:8787/alertmanager') + (q.toString() ? '?' + q : '');
fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  .then(async (r) => console.log(`보냄: ${ep.alerts.length}건 → ${url} · 응답 ${r.status} ${await r.text()}`))
  .catch((e) => { console.error('전송 실패 (서버를 먼저 켜세요: node server.js): ' + e.message); process.exit(1); });
