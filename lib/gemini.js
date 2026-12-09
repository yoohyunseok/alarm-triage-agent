// Gemini(Google AI Studio) 어댑터: agent.js의 Claude 형식 요청/응답을 Gemini REST generateContent로 바꿔 준다.
// 같은 도구 루프를 공급자만 바꿔 쓰기 위함. thoughtSignature는 다음 턴에 그대로 돌려줘야 해서 블록에 보관한다.
const URL_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 두 신호 중 하나라도 멈추면 멈추는 신호 (Node 18에는 AbortSignal.any가 없어서 직접 만듦)
function anySignal(a, b) {
  if (!b) return a;
  const ac = new AbortController(), stop = () => ac.abort();
  for (const s of [a, b]) { if (s.aborted) { stop(); break; } s.addEventListener('abort', stop, { once: true }); }
  return ac.signal;
}

function toGemini(messages) {
  const names = {};
  return messages.map((m) => {
    if (typeof m.content === 'string') return { role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] };
    if (m.role === 'assistant') {
      return { role: 'model', parts: m.content.map((b) => {
        if (b.type === 'tool_use') { names[b.id] = b.name; return { functionCall: { name: b.name, args: b.input || {}, ...(b._gid ? { id: b._gid } : {}) }, ...(b._sig ? { thoughtSignature: b._sig } : {}) }; }
        return { text: b.text || '', ...(b._sig ? { thoughtSignature: b._sig } : {}) };
      }) };
    }
    return { role: 'user', parts: m.content.map((b) => {
      if (b.type === 'tool_result') {
        let out; try { out = JSON.parse(b.content); } catch { out = b.content; }
        return { functionResponse: { name: names[b.tool_use_id], response: b.is_error ? { error: out } : { result: out }, ...(b._gid ? { id: b._gid } : {}) } };
      }
      return { text: b.text };
    }) };
  });
}

function makeGeminiClient({ apiKey = process.env.GEMINI_API_KEY, model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite', fallbackModels = ['gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-3.5-flash'], maxRetries = 10, timeoutMs = 90000, minGapMs = Number(process.env.GEMINI_MIN_GAP_MS || 4000) } = {}) {
  if (!apiKey) throw new Error('GEMINI_API_KEY가 없어요 (.env 확인)');
  let last = 0, k0 = 0; const dead = new Set(); // 일일 한도가 끝난 모델
  async function create(p) {
    const body = {
      systemInstruction: { parts: [{ text: p.system }] },
      contents: toGemini(p.messages),
      tools: [{ functionDeclarations: p.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }],
      generationConfig: { maxOutputTokens: p.max_tokens || 8192 },
    };
    const models = [model, ...fallbackModels.filter((m) => m !== model)];
    while (dead.has(models[k0])) k0++;
    for (let i = 0, k = k0; ; i++) {
      const wait = last + minGapMs - Date.now(); if (wait > 0) await sleep(wait); // 무료 등급 분당 한도를 넘지 않게 간격 두기
      last = Date.now();
      let r, d;
      if (p.signal && p.signal.aborted) throw new Error('AI 조사 중단됨');
      try {
        r = await fetch(URL_BASE + models[k] + ':generateContent', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, body: JSON.stringify(body), signal: anySignal(AbortSignal.timeout(timeoutMs), p.signal) });
        d = await r.json().catch(() => ({}));
      } catch (e) { // 응답이 안 오면 혼잡으로 보고 다음 모델로
        if (p.signal && p.signal.aborted) throw new Error('AI 조사 중단됨'); // 바깥 시간 제한(triage)으로 멈춘 경우
        if (process.env.GEMINI_DEBUG) console.error('[gemini]', models[k], 'timeout/network', e.name);
        r = { status: 504, ok: false }; d = {};
      }
      // 503(혼잡)은 바로 다음 모델로, 429(한도)는 잠깐 쉬고 재시도
      if (r.status >= 500 && k < models.length - 1 && !dead.has(models[k + 1])) { k++; continue; }
      if ((r.status === 429 || r.status >= 500) && i < maxRetries) {
        const ri = ((d.error && d.error.details) || []).find((x) => x.retryDelay);
        const hint = ri ? parseFloat(ri.retryDelay) * 1000 + 1000 : 0;
        if (process.env.GEMINI_DEBUG) console.error('[gemini]', models[k], r.status, JSON.stringify((d.error && d.error.details) || []).slice(0, 600));
        const daily = JSON.stringify(d.error || '').includes('PerDay');
        if (r.status === 429 && daily) { dead.add(models[k]); if (dead.size >= models.length) throw new Error('모든 Gemini 모델의 무료 일일 한도 소진 (한국 시간 오후 4~5시쯤 초기화)'); }
        if (r.status === 429) { do k = (k + 1) % models.length; while (dead.has(models[k])); } // 모델마다 한도가 따로라 다음 모델로
        if (r.status === 429 && daily) continue;
        await sleep(Math.max(hint, Math.min(30000, 3000 * 2 ** i))); continue;
      }
      if (!r.ok) throw new Error(`Gemini ${r.status}: ${(d.error && d.error.message || '').slice(0, 200)}`);
      const cand = (d.candidates || [])[0];
      if (!cand) throw new Error('Gemini 응답 없음: ' + JSON.stringify(d.promptFeedback || {}));
      const parts = (cand.content && cand.content.parts) || [];
      let n = 0;
      const content = parts.filter((x) => x.functionCall || (x.text && !x.thought)).map((x) => x.functionCall
        ? { type: 'tool_use', id: 'g' + Date.now() + '_' + (n++), _gid: x.functionCall.id, _sig: x.thoughtSignature, name: x.functionCall.name, input: x.functionCall.args || {} }
        : { type: 'text', text: x.text, _sig: x.thoughtSignature });
      const stop = cand.finishReason === 'MAX_TOKENS' ? 'max_tokens' : cand.finishReason === 'SAFETY' || cand.finishReason === 'PROHIBITED_CONTENT' ? 'refusal' : content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      return { stop_reason: stop, model: d.modelVersion || models[k], content, usage: d.usageMetadata };
    }
  }
  return { provider: 'gemini', beta: { messages: { create } } };
}
module.exports = { makeGeminiClient, toGemini };
