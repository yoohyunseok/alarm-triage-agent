// AI 조사 시간 측정 + AI 실패 시험. 결과는 data/timing.json, data/timing.js (화면이 읽음)
//   node scripts/measure.js                 → 기본 사례 6건을 실제 AI로 조사해 시간 측정 + 실패 시험 3가지
//   node scripts/measure.js S1_deploy_rollback re2ob_...   → 고른 사례만
// 녹화본(data/recorded.json)은 건드리지 않는다. 정확도 숫자는 녹화본 기준 그대로.
const fs = require('fs');
const path = require('path');
const Core = require('../core.js');
const { triage } = require('../lib/agent.js');
const { makeClient } = require('../lib/llm.js');
const { makeGeminiClient } = require('../lib/gemini.js');
const { loadDataset } = require('../server.js');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'timing.json');
const DEFAULT = ['S1_deploy_rollback', 'S8_unrelated_deploy', 'S7_traffic', 're2ob_currencyservice_delay_1', 're2ob_productcatalogservice_loss_1', 're2ob_checkoutservice_mem_1'];
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const ep = (id) => { const d = loadDataset(id); return Core.buildEpisode(d.caseData, d.scenario); };

(async () => {
  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT)) : { runs: {}, failures: [] };
  const runs = prev.runs || {};
  const client = makeClient();
  for (const id of only.length ? only : DEFAULT) {
    process.stdout.write(`${id} ... `);
    const r = await triage(ep(id), { client });
    runs[id] = r.aiFailed
      ? { ok: false, kind: r.aiFailKind, error: r.aiError, ai_s: +(r.aiElapsedMs / 1000).toFixed(1), rule_ms: r.ruleMs, verdict: r.verdict, at: new Date().toISOString() }
      : { ok: true, ai_s: +(r.elapsedMs / 1000).toFixed(1), rule_ms: r.ruleMs, turns: r.turns, tool_calls: r.calls.length, model: r.model, verdict: r.verdict, root: r.root, at: new Date().toISOString() };
    console.log(r.aiFailed ? `AI 실패(${r.aiFailKind}) ${runs[id].ai_s}초 → 규칙 판정 ${r.verdict}` : `${runs[id].ai_s}초 · 도구 ${r.calls.length}회 · ${r.model} · 원인 ${r.root} · ${r.verdict}`);
    fs.writeFileSync(OUT, JSON.stringify({ ...prev, runs }, null, 1));
  }

  // 실패 시험: AI가 없거나 느리거나 키가 틀려도 규칙 판정이 그대로 나오는지, 얼마나 빨리 대체되는지
  const failures = [];
  const S1 = ep('S1_deploy_rollback'), floor = Core.ruleJudge(S1).verdict;
  const cases = [
    ['AI 서버 응답 없음 (연결 실패)', { makeClient: () => { throw new Error('AI 서버 연결 실패 (시험)'); } }],
    ['AI가 느림 (시간 제한 5초로 시험)', { client, timeoutMs: 5000 }],
    ['API 키 틀림', { client: makeGeminiClient({ apiKey: 'invalid-key-for-test' }) }],
  ];
  for (const [name, o] of cases) {
    const t = Date.now();
    const r = await triage(S1, o);
    failures.push({ name, fallback: !!r.aiFailed, kind: r.aiFailKind || null, rule_ms: r.ruleMs, fallback_s: +((Date.now() - t) / 1000).toFixed(1), verdict: r.verdict, verdict_same_as_rule: r.verdict === floor, owner: r.owner });
    console.log(`[실패 시험] ${name}: ${r.aiFailed ? `규칙 판정만 적용(${r.aiFailKind})` : 'AI 성공(시험 실패)'} · 판정 ${r.verdict} · ${failures.at(-1).fallback_s}초`);
  }
  const ok = Object.values(runs).filter((x) => x.ok).map((x) => x.ai_s).sort((a, b) => a - b);
  const stats = ok.length ? { n: ok.length, min: ok[0], max: ok.at(-1), median: ok[Math.floor((ok.length - 1) / 2)], avg: +(ok.reduce((s, x) => s + x, 0) / ok.length).toFixed(1) } : null;
  const out = { measured_at: new Date().toISOString(), note: 'Gemini 무료 등급, 호출 간격 4초(GEMINI_MIN_GAP_MS). 녹화본과 별도 실행', runs, stats, failures };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  fs.writeFileSync(path.join(ROOT, 'data', 'timing.js'), `// 자동 생성: node scripts/measure.js\nwindow.Timing = ${JSON.stringify(out)};\n`);
  console.log('저장: data/timing.json, data/timing.js', stats ? `· AI 조사 ${stats.n}건 중앙값 ${stats.median}초 (${stats.min}~${stats.max}초)` : '');
})().catch((e) => { console.error(e); process.exit(1); });
