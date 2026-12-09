// Gemini vs Claude Code(claude -p) 조사 비교. Gemini 기준은 data/timing.json(scripts/measure.js 결과)을 그대로 쓴다.
//   node scripts/compare_claude.js [사례 id ...]   → data/timing_claude.json
// 모델은 CLAUDE_CLI_MODEL (기본 sonnet). 녹화본(data/recorded.json)과 Gemini 측정값은 건드리지 않는다.
const fs = require('fs');
const path = require('path');
const Core = require('../core.js');
const { triage } = require('../lib/agent.js');
const { makeClaudeCliClient } = require('../lib/claude-cli.js');
const { loadDataset } = require('../server.js');

const ROOT = path.join(__dirname, '..');
const GEM = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'timing.json'), 'utf8')).runs;
const ids = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(GEM);
const client = makeClaudeCliClient();
const model = process.env.CLAUDE_CLI_MODEL || 'sonnet';
const OUT = path.join(ROOT, 'data', `timing_claude_${model}.json`);

(async () => {
  const runs = {};
  for (const id of ids) {
    const d = loadDataset(id), ep = Core.buildEpisode(d.caseData, d.scenario);
    process.stdout.write(`${id} ... `);
    const r = await triage(ep, { client });
    const truth = ep.truth.root;
    runs[id] = r.aiFailed
      ? { ok: false, kind: r.aiFailKind, error: r.aiError, ai_s: +(r.aiElapsedMs / 1000).toFixed(1), truth }
      : { ok: true, ai_s: +(r.elapsedMs / 1000).toFixed(1), turns: r.turns, tool_calls: r.calls.length, model: r.model, verdict: r.verdict, root: r.root, truth, root_ok: r.root === truth, action: r.action && r.action.type, summary: r.summary };
    const x = runs[id];
    console.log(x.ok ? `${x.ai_s}초 · 도구 ${x.tool_calls}회 · 원인 ${x.root} (${x.root_ok ? '맞음' : '틀림, 정답 ' + truth}) · ${x.verdict} · 조치 ${x.action}` : `실패(${x.kind}) ${x.ai_s}초 ${x.error}`);
    fs.writeFileSync(OUT, JSON.stringify({ measured_at: new Date().toISOString(), runs }, null, 1));
  }

  const stat = (rs) => {
    const ok = rs.filter((x) => x.ok), t = ok.map((x) => x.ai_s).sort((a, b) => a - b);
    return { done: `${ok.length}/${rs.length}`, median_s: t.length ? t[Math.floor((t.length - 1) / 2)] : null, range_s: t.length ? `${t[0]}~${t.at(-1)}` : '-', root_ok: `${ok.filter((x) => x.root_ok).length}/${rs.length}` };
  };
  const truthOf = (id) => { const d = loadDataset(id); return Core.buildEpisode(d.caseData, d.scenario).truth.root; };
  const gem = ids.map((id) => ({ ...GEM[id], root_ok: GEM[id].ok && GEM[id].root === truthOf(id) }));
  const cla = ids.map((id) => runs[id]);
  const summary = { gemini: stat(gem), claude: stat(cla) };
  console.log('\n사례별 (Gemini | Claude)');
  ids.forEach((id, i) => console.log(`${id}: ${gem[i].ok ? `${gem[i].ai_s}초 ${gem[i].root}` : `실패(${gem[i].kind})`} | ${cla[i].ok ? `${cla[i].ai_s}초 ${cla[i].root}` : `실패(${cla[i].kind})`}`));
  console.log('\n요약', JSON.stringify(summary, null, 1));
  fs.writeFileSync(OUT, JSON.stringify({ measured_at: new Date().toISOString(), model, runs, summary }, null, 1));
})().catch((e) => { console.error(e); process.exit(1); });
