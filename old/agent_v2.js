// LLM 에이전트 판정 루프 (Claude Messages API, 수동 도구 루프)
// 규칙 전처리 → LLM이 도구로 정보를 조회하며 체크리스트 판단 → 규칙 안전장치
const Anthropic = require('@anthropic-ai/sdk').default;
const Pipeline = require('../pipeline.js');
const Tools = require('../tools.js');

const MODEL = process.env.ALARM_AGENT_MODEL || 'claude-opus-5-5';
const MAX_TURNS = 8;

const SYSTEM = `너는 IT 서비스 온콜 팀의 장애 알람 1차 판별 에이전트다. 운영 환경 알람 묶음 하나를 받아, 도구로 필요한 정보를 직접 조회한 뒤 체크리스트를 판단한다.

체크리스트 (Google SRE Book 6장 호출 기준)
1. 사용자 영향: 5xx 에러율 1% 이상, 또는 p99 지연이 지연 목표 이상이면 있음.
2. 긴급성: 현재 추세로 1시간 안에 한계(에러 예산·용량)에 도달하면 있음.
3. 조치 가능성: 런북에 롤백·스케일아웃·기능 차단 같은 정해진 조치가 있고 지금 상황에 맞으면 있음. 최근 배포 직후 문제면 롤백, 트래픽·CPU·메모리 포화면 스케일아웃, 외부 의존성 장애면 기능 차단·우회, 그 밖은 핫픽스.

보수적 판단 규칙
- 데이터가 없거나 수집이 안 되면 그 항목은 '있음'으로 본다.
- 값이 기준의 ±20% 이내(에러율 0.8~1.2%, 지연 목표의 80% 이상, 한계 도달 72분 이내)면 '있음'으로 본다.
- 같은 시간대 다른 서비스 알람은 영향 범위 근거로만 쓰고, 묶인 알람 수가 많을수록 영향이 넓다고 본다.

판정: 사용자 영향과 긴급성이 모두 있으면 '즉시 호출', 그 외는 '대시보드'.
자신의 확신도나 확률은 쓰지 않는다. 근거(evidence)에는 도구에서 조회한 실제 값과 도구 이름을 짧게 적는다.
1차 조치(action_line)는 우아한형제들 장애 대응 원칙처럼 '원인 분석보다 복구 먼저'로, 담당자가 바로 할 일 한 줄로 쓴다.
summary는 한 문장. 모든 텍스트는 한국어로 짧게.
필요한 도구를 먼저 조회하고(최소 get_metrics와 get_runbook), 마지막에 submit_judgment를 한 번 호출해 제출한다.`;

function alertView(a) {
  return { labels: a.labels, annotations: a.annotations, startsAt: a.startsAt, status: a.status };
}

async function judgeWithLLM(ALERTS, group, { client = new Anthropic(), onEvent } = {}) {
  const a = Pipeline.analyze(group);
  if (a.ignored) return Pipeline.ignoredResult(group, a);

  const impl = Tools.makeTools(ALERTS, group);
  const tools = [...Tools.TOOL_DEFS.map((t) => ({ ...t, strict: true })), Tools.SUBMIT];
  const messages = [{
    role: 'user',
    content: `다음 알람 묶음(같은 서비스 10분 내 반복 ${group.alerts.length}건)을 판정해 줘. 개발 환경·점검 테스트 알람은 이미 걸러졌다.\n\n${JSON.stringify(group.alerts.map(alertView), null, 2)}`,
  }];
  const calls = [];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      tools,
      messages,
    });
    if (res.stop_reason === 'refusal') throw new Error('모델이 요청을 거절함');
    if (res.stop_reason === 'max_tokens') throw new Error('응답이 max_tokens에서 잘림');
    messages.push({ role: 'assistant', content: res.content });

    const uses = res.content.filter((b) => b.type === 'tool_use');
    const submit = uses.find((b) => b.name === 'submit_judgment');
    if (submit) {
      const out = Pipeline.fromLLM(group, a, calls, submit.input);
      out.model = res.model;
      return out;
    }
    if (!uses.length) {
      messages.push({ role: 'user', content: '조회가 끝났으면 submit_judgment로 판정을 제출해 줘.' });
      continue;
    }
    const results = uses.map((u) => {
      let output, isError = false;
      try {
        if (!impl[u.name]) throw new Error('알 수 없는 도구: ' + u.name);
        output = impl[u.name](u.input || {});
      } catch (e) { output = { error: e.message }; isError = true; }
      const call = { name: u.name, input: u.input, output };
      calls.push(call);
      if (onEvent) onEvent(call);
      return { type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(output), is_error: isError };
    });
    messages.push({ role: 'user', content: results });
  }
  throw new Error('판정 제출 없이 최대 반복 도달');
}

// LLM 실패 시 규칙 판정으로 대체
async function judge(ALERTS, group, opts = {}) {
  if (!process.env.ANTHROPIC_API_KEY && !opts.client) return { ...Pipeline.ruleTrace(ALERTS, group), fallbackReason: 'API 키 없음' };
  try {
    return await judgeWithLLM(ALERTS, group, opts);
  } catch (e) {
    return { ...Pipeline.ruleTrace(ALERTS, group), fallbackReason: 'LLM 오류: ' + e.message };
  }
}

module.exports = { judge, judgeWithLLM, SYSTEM, MODEL };
