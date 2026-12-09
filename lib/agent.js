// LLM 조사 루프 (Claude Messages API 형식의 수동 도구 루프. Gemini는 lib/gemini.js 어댑터로 같은 형식을 씀)
// 규칙 전처리 → LLM이 지표·로그·트레이스·배포·런북을 조회해 원인·담당자·조치 결정 → 규칙 하한선
const Core = require('../core.js');

const MODEL = process.env.ALARM_AGENT_MODEL || 'claude-opus-5-5'; // Claude 쓸 때만
const MAX_TURNS = 12;

const SYSTEM = `너는 쇼핑몰(Online Boutique, 마이크로서비스) 온콜 팀의 장애 알람 1차 판별 에이전트다.
같은 시간대에 울린 알람 묶음을 받으면 도구로 정보를 직접 조회해 다음을 정한다.

1. 원인 서비스: 알람이 울린 서비스가 원인이 아닐 수 있다. 상위 서비스(예: frontend, checkout)의 지연은 하위 서비스 지연이 번진 것일 때가 많다. get_trace_calls로 호출 관계를 따라 지연·오류가 처음 생긴 곳을 찾고, get_metrics·get_logs로 그 서비스 자체에 자원 이상이나 에러가 있는지 확인한다.
   주의: 서비스의 p90 지표는 하위 호출을 기다린 시간까지 포함한다. get_trace_calls에서 그 서비스가 부르는 하위 호출의 지연이 함께 커졌다면 원인은 하위 서비스다. 배포 기록이 있다는 이유만으로 원인으로 정하지 않는다.
2. 체크리스트 (Google SRE Book 6장)
   - 사용자 영향: 사용자 요청 경로(frontend 응답, frontend가 직접 부르는 서비스 호출)에서 p90 응답 시간이 평소의 2배 이상이면서 100ms 이상 늘었거나, 5xx 오류율이 1% 이상이면 있음. 내부 서비스끼리의 지연(예: 5ms→15ms)은 사용자 영향이 아니라 원인 조사 단서다. 알람의 scope가 user인 알람이 사용자 경로 알람이다.
   - 긴급성: (가) 사용자 영향이 5분 이상 이어짐(5xx 10% 이상이면 바로 긴급) (나) 메모리·CPU가 지금 증가 속도로 1시간 안에 한도 100%에 닿음(한도 정보가 있을 때만 계산). 규칙이 계산한 긴급성 근거를 그대로 참고한다.
   - 조치 가능성: 런북에 허용된 조치(재시작·스케일아웃·직전 버전 롤백) 중 지금 상황에 맞는 게 있는가.
   사용자 경로 지표가 빠져 판단할 수 없으면 사용자 영향과 긴급성을 있음으로 본다.
   자원(CPU·메모리·디스크)만 늘고 사용자 영향 기준에 못 미치면 사용자 영향은 없음이다.
3. 판정: 사용자 영향과 긴급성이 모두 있으면 '즉시 호출', 그 외 '대시보드'.
4. 담당자: 원인 서비스의 런북 담당자.
5. 조치 하나: 원인 서비스 최근 배포가 원인으로 보이면 롤백, 트래픽 급증이면 스케일아웃, 자원 이상(CPU·메모리·디스크·소켓)이나 네트워크 이상이면 재시작. 원인과 관계없는 서비스의 배포는 롤백하지 않는다. 실행은 사람이 승인한 뒤에만 이뤄진다는 전제로 준비만 한다.
   fallback_action은 첫 조치로 회복되지 않을 때 다음에 시도할 조치다.

자신의 확신도나 확률은 쓰지 않는다. 근거(evidence)에는 조회한 실제 값과 도구 이름을 짧게 적는다.
모든 텍스트는 한국어, 각 근거는 한두 문장. summary는 온콜이 폰으로 보고 바로 이해할 한 문장.
필요한 만큼 조회한 뒤 마지막에 submit_judgment를 한 번 호출한다.`;

function alertView(groups) {
  return groups.map((g) => ({ service: g.service, env: g.env, alert_types: g.kinds, scope: [...new Set(g.alerts.map((a) => a.labels.scope).filter(Boolean))], count: g.alerts.length, first: g.alerts[0].annotations.summary, first_fired_kst: Core.kst(g.alerts[0].firedAt) }));
}

async function investigate(ep, { client = require('./llm.js').makeClient(), onEvent, signal } = {}) {
  const t0 = Date.now();
  const groups = Core.groupAlerts(ep.alerts);
  const rc = Core.ruleCheck(ep, groups);
  if (rc.ignore) return { mode: 'rule', verdict: '무시', ignoreReason: rc.reason, groups, rule: rc, calls: [] };
  if (!groups.length) return { mode: 'rule', verdict: '알람 없음', groups, rule: rc, calls: [] };

  const impl = Core.makeTools(ep, groups);
  const tools = [...Core.TOOL_DEFS, Core.SUBMIT];
  const messages = [{ role: 'user', content: `같은 시간대 알람 묶음 ${groups.length}개(알람 ${ep.alerts.length}건)를 조사해 판정해 줘. 개발 환경·점검 테스트 알람은 규칙으로 이미 걸렀다.\n규칙 계산: 사용자 영향 ${rc.impact ? '있음' : '없음'} (${rc.impactText}) / 긴급성 ${rc.urgent ? '있음' : '없음'} (${rc.urgencyText}) → 규칙 하한선 '${rc.floor}'\n\n${JSON.stringify(alertView(groups), null, 1)}` }];
  const calls = [];
  const finish = (j, model, turns) => {
    const f = Core.applyFloor(rc.floor, j.verdict);
    return {
      mode: 'llm', model, groups, rule: rc, calls,
      root: j.root_cause_service, rootEvidence: j.root_cause_evidence, owner: (Core.RUNBOOK[j.root_cause_service] || {}).owner || '서비스 담당 온콜',
      checklist: { user_impact: j.user_impact, urgency: j.urgency, actionability: j.actionability },
      llmVerdict: j.verdict, verdict: f.verdict, review: f.review, floorNote: f.note,
      action: j.action, fallback: j.fallback_action, summary: j.summary,
      elapsedMs: Date.now() - t0, turns,
    };
  };

  // Claude Code(claude -p)는 도구 루프를 스스로 돌리므로 같은 지시문·도구·제출 형식만 넘기고 결과를 받는다
  if (client.provider === 'claude-cli') {
    const r = await client.run({ ep, system: SYSTEM, prompt: messages[0].content, maxTurns: MAX_TURNS, signal });
    for (const c of r.calls) { calls.push(c); if (onEvent) onEvent(c); }
    return finish(r.judgment, r.model, r.turns);
  }

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (signal && signal.aborted) throw new Error('AI 조사 중단됨');
    const res = await (client.provider === 'claude'
      ? client.beta.messages.create({ model: MODEL, max_tokens: 16000, output_config: { effort: 'medium' }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default', system: SYSTEM, tools, messages }, signal ? { signal } : undefined)
      : client.beta.messages.create({ max_tokens: 16000, system: SYSTEM, tools, messages, signal }));
    if (res.stop_reason === 'refusal') throw new Error('모델이 요청을 거절함');
    if (res.stop_reason === 'max_tokens') throw new Error('응답이 max_tokens에서 잘림');
    messages.push({ role: 'assistant', content: res.content });
    const uses = res.content.filter((b) => b.type === 'tool_use');
    const submit = uses.find((b) => b.name === 'submit_judgment');
    if (submit) return finish(submit.input, res.model, turn + 1);
    if (!uses.length) { messages.push({ role: 'user', content: '조사가 끝났으면 submit_judgment로 제출해 줘.' }); continue; }
    const results = uses.map((u) => {
      let output, isError = false;
      try { if (!impl[u.name]) throw new Error('알 수 없는 도구: ' + u.name); output = impl[u.name](u.input || {}); }
      catch (e) { output = { error: e.message }; isError = true; }
      const call = { name: u.name, input: u.input, output };
      calls.push(call); if (onEvent) onEvent(call);
      return { type: 'tool_result', tool_use_id: u.id, ...(u._gid ? { _gid: u._gid } : {}), content: JSON.stringify(output), is_error: isError };
    });
    messages.push({ role: 'user', content: results });
  }
  throw new Error('판정 제출 없이 최대 반복 도달');
}

// ── AI 실패 대비: 규칙 판정을 먼저 내보내고, AI 조사는 시간 제한 안에서만 덧붙인다 ──
// AI가 느리거나(시간 초과) 오류·무료 한도 초과면 규칙 판정만으로 호출/대시보드를 그대로 진행한다.
// 규칙 판정은 AI를 기다리지 않으므로 호출이 AI 때문에 늦어지지 않는다.
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_S || 180) * 1000; // 12/8 실제 환경 측정: 49·51·197초 (무료 등급, 호출 간격 4초)

function failKind(msg) {
  if (/시간 초과|timeout|중단/i.test(msg)) return '시간 초과';
  if (/최대 반복|판정 제출 없이/.test(msg)) return 'AI가 판정을 못 냄';
  if (/한도|429|quota/i.test(msg)) return '무료 한도 초과';
  if (/KEY|키가 없|401|403/i.test(msg)) return 'API 키 문제';
  if (/연결|fetch failed|network|ECONN|ENOTFOUND|5\d\d/i.test(msg)) return 'AI 서버 연결 실패';
  return 'AI 오류';
}

function fallbackResult(rule, err, aiElapsedMs) {
  const kind = failKind(err.message || String(err));
  return {
    ...rule, mode: 'rule-fallback', aiFailed: true, aiError: err.message || String(err), aiFailKind: kind, aiElapsedMs,
    floorNote: `AI 조사 실패(${kind}), 규칙 판정만 적용`,
    rootEvidence: '규칙 판정: 가장 먼저 알람이 울린 서비스를 원인으로 봄 (AI 조사 실패)',
    summary: `AI 조사 실패(${kind}) · 규칙 판정만 적용. ${rule.summary}`,
  };
}

// onRule(rule): 규칙 판정이 나오자마자 호출 (예: Slack 1차 알림). onAi(result): AI 결과 또는 실패 대체 결과
async function triage(ep, { client, makeClient = () => require('./llm.js').makeClient(), timeoutMs = AI_TIMEOUT_MS, onRule, onAi, onEvent } = {}) {
  const t0 = Date.now();
  const rule = Core.ruleJudge(ep);
  rule.ruleMs = Date.now() - t0;
  if (onRule) await onRule(rule);
  if (rule.verdict === '무시' || !rule.groups.length) { const r = { ...rule, aiSkipped: true }; if (onAi) await onAi(r); return r; }
  const ac = new AbortController(), tAi = Date.now();
  let timer, out;
  try {
    const c = client || makeClient();
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => { ac.abort(); rej(new Error(`AI 조사 시간 초과 (${Math.round(timeoutMs / 1000)}초)`)); }, timeoutMs); });
    out = await Promise.race([investigate(ep, { client: c, signal: ac.signal, onEvent }), timeout]);
    out.ruleMs = rule.ruleMs;
  } catch (e) {
    ac.abort();
    out = fallbackResult(rule, e, Date.now() - tAi);
  } finally { clearTimeout(timer); }
  if (onAi) await onAi(out);
  return out;
}

module.exports = { investigate, triage, fallbackResult, failKind, SYSTEM, MODEL, AI_TIMEOUT_MS };
