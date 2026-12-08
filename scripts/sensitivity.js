// 민감도 분석: 알람 기준 값을 바꿔 가며 RE2 30건의 호출 수·놓친 장애가 어떻게 변하는지 계산 (정답은 evaluate.js의 원자료 기준으로 고정)
// 사용: node scripts/sensitivity.js  → data/sensitivity.json, data/sensitivity.js (화면 '비교 결과'가 읽음)
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
const RE2 = require('../re2.js'), Core = require('../core.js'), { hadImpact } = require('../evaluate.js');
const dir = path.join(ROOT, 'data', 'cases');
const cases = fs.readdirSync(dir).filter((f) => f.startsWith('re2ob')).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f))));
const keep = { ...RE2.RULE };

function run(over) {
  Object.assign(RE2.RULE, keep, over);
  let alerts = 0, pages = 0, missed = 0, early = 0, impact = 0;
  for (const c of cases) {
    const ep = Core.buildEpisode(c), v = Core.ruleJudge(ep).verdict;
    const pre = Math.floor((c.inject_time - c.t0) / c.bucket_s);
    alerts += ep.alerts.length;
    if (ep.alerts.some((a) => a.labels.scope === 'user' && a.bucket < pre)) early++; // 장애 주입 전(평소)에 울린 사용자 영향 알람 = 잘못된 알람
    const hit = hadImpact(ep); if (hit) impact++;
    if (v === '즉시 호출') pages++; else if (hit) missed++;
  }
  Object.assign(RE2.RULE, keep);
  return { alerts, pages, missed, impact, falseBefore: early };
}

const rows = [];
for (const latencyX of [2, 3, 5]) for (const latencyAddMs of [0, 100, 300])
  rows.push({ group: '응답 시간 배수·하한', latencyX, latencyAddMs, pageMin: 5, ...run({ latencyX, latencyAddMs }) });
for (const pageBuckets of [2, 6, 10, 20])
  rows.push({ group: '호출까지 지속 시간', latencyX: 2, latencyAddMs: 100, pageMin: pageBuckets / 2, ...run({ pageBuckets }) });
const out = { generated: new Date().toISOString().slice(0, 10), cases: cases.length, chosen: { latencyX: keep.latencyX, latencyAddMs: keep.latencyAddMs, pageMin: keep.pageBuckets / 2 }, rows };
fs.writeFileSync(path.join(ROOT, 'data', 'sensitivity.json'), JSON.stringify(out, null, 1));
fs.writeFileSync(path.join(ROOT, 'data', 'sensitivity.js'), '// 자동 생성: node scripts/sensitivity.js\nwindow.SENSITIVITY = ' + JSON.stringify(out) + ';\n');
console.log('배수 하한ms 호출까지(분) | 알람 호출 놓침/영향 평소오탐');
for (const r of rows) console.log(`${r.latencyX}배 +${r.latencyAddMs}ms ${r.pageMin}분 | ${r.alerts} ${r.pages} ${r.missed}/${r.impact} ${r.falseBefore}`);
