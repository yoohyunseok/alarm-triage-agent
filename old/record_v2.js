// 전체 시나리오를 실제 LLM으로 판정해 recorded.js로 저장 (정적 배포에서 재생용)
// 사용: ANTHROPIC_API_KEY=... node scripts/record.js
const fs = require('fs');
const path = require('path');
const { ALERTS } = require('../scenarios.js');
const Engine = require('../engine.js');
const { judgeWithLLM, MODEL } = require('../lib/agent.js');

(async () => {
  const groups = Engine.groupAlerts(ALERTS);
  const out = {};
  for (const g of groups) {
    const key = g.alerts.map((a) => a.id).join(',');
    process.stdout.write(`${g.id} ${g.service} ... `);
    try {
      const r = await judgeWithLLM(ALERTS, g);
      out[key] = { ...r, mode: r.mode === 'llm' ? 'recorded' : r.mode };
      console.log(`${r.verdict}${r.review ? ' (사람 검토)' : ''} · 도구 ${r.calls.length}회`);
    } catch (e) {
      console.log('실패: ' + e.message);
    }
  }
  const body = `// 자동 생성: node scripts/record.js (${new Date().toISOString().slice(0, 10)}, ${MODEL})\n(function (r) { const REC = ${JSON.stringify(out, null, 1)};\nif (typeof module !== 'undefined' && module.exports) module.exports = REC; else r.Recorded = REC; })(typeof window !== 'undefined' ? window : globalThis);\n`;
  fs.writeFileSync(path.join(__dirname, '..', 'recorded.js'), body);
  console.log('recorded.js 저장');
})();
