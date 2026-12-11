// 38건 전체를 실제 LLM으로 조사해 recorded.js로 저장 (정적 배포 화면에서 재생용)
// 사용: node scripts/record.js [사례id ...]   (.env의 LLM_PROVIDER·키 사용, 끝난 건은 건너뜀, --redo로 다시)
// 다른 모델 녹화본: REC_NAME=sonnet LLM_PROVIDER=claude-cli node scripts/record.js → data/recorded_sonnet.json, recorded_sonnet.js
const fs = require('fs');
const path = require('path');
const Core = require('../core.js');
const { investigate } = require('../lib/agent.js');
const { makeClient } = require('../lib/llm.js');

const ROOT = path.join(__dirname, '..');
const NAME = process.env.REC_NAME || '', SUFFIX = NAME ? '_' + NAME : '';
const JSON_OUT = path.join(ROOT, 'data', `recorded${SUFFIX}.json`);
const VAR = 'Recorded' + (NAME ? NAME[0].toUpperCase() + NAME.slice(1) : '');
const args = process.argv.slice(2), redo = args.includes('--redo'), only = args.filter((a) => !a.startsWith('--'));

const cases = Object.fromEntries(fs.readdirSync(path.join(ROOT, 'data/cases')).filter((f) => f.startsWith('re2ob')).map((f) => { const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/cases', f))); return [c.id, c]; }));
const scenarios = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/scenarios.json')));
const episodes = [...Object.values(cases).map((c) => Core.buildEpisode(c)), ...scenarios.map((s) => Core.buildEpisode(cases[s.base], s))];

function writeJs(rec) {
  fs.writeFileSync(JSON_OUT, JSON.stringify(rec, null, 1));
  const body = `// 자동 생성: node scripts/record.js (${new Date().toISOString().slice(0, 10)})\n(function (r) { const REC = ${JSON.stringify(rec)};\nif (typeof module !== 'undefined' && module.exports) module.exports = REC; else r.${VAR} = REC; })(typeof window !== 'undefined' ? window : globalThis);\n`;
  fs.writeFileSync(path.join(ROOT, `recorded${SUFFIX}.js`), body);
}

(async () => {
  const rec = fs.existsSync(JSON_OUT) ? JSON.parse(fs.readFileSync(JSON_OUT)) : {};
  const client = makeClient();
  for (const ep of episodes) {
    if (only.length && !only.includes(ep.id)) continue;
    if (rec[ep.id] && !redo) continue;
    const t = Date.now();
    process.stdout.write(`${ep.id} ... `);
    try {
      const r = await investigate(ep, { client });
      if (r.mode !== 'llm') { console.log(`${r.verdict} (규칙, AI 호출 없음)`); continue; }
      rec[ep.id] = { model: r.model, root: r.root, rootEvidence: r.rootEvidence, checklist: r.checklist, llmVerdict: r.llmVerdict, action: r.action, fallback: r.fallback, summary: r.summary, elapsedMs: r.elapsedMs, turns: r.turns,
        calls: r.calls.map((c) => ({ name: c.name, input: c.input, output: c.output })) };
      writeJs(rec);
      const truth = ep.truth && ep.truth.root;
      console.log(`${r.verdict} · 원인 ${r.root}${truth ? (r.root === truth ? ' ✓' : ` ✗(정답 ${truth})`) : ''} · 조치 ${r.action.type} · 도구 ${r.calls.length}회 · ${((Date.now() - t) / 1000).toFixed(0)}초`);
    } catch (e) { console.log('실패: ' + e.message); }
  }
  writeJs(rec);
  console.log(`저장: ${Object.keys(rec).length}건`);
})();
