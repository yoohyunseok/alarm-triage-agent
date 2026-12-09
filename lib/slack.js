// Slack 메시지 만들기 (Block Kit 형식). 서버(server.js)가 실제 Slack으로 보내는 메시지와
// 데모 화면(index.html)의 'Slack 메시지' 카드가 같은 함수로 만들어진다.
// 1차: 규칙 판정이 나오자마자 보냄 (AI를 기다리지 않음) / 2차: AI 조사 결과 또는 'AI 조사 실패, 규칙 판정만 적용'
// 버튼은 승인 화면 링크다. Slack 안에서 바로 승인하려면 인터넷에 열린 서버(Slack Interactivity)가 필요해 데모에선 화면에서 승인한다.
(function (root) {
  const Core = root.Core || require('../core.js');
  const A = Core.ACTION_KO, S = Core.short;
  const ICON = { '즉시 호출': ':red_circle:', '대시보드': ':large_yellow_circle:', '무시': ':white_circle:', '알람 없음': ':white_circle:' };
  const sec = (ms) => (ms == null ? '-' : ms < 1000 ? '1초 미만' : `${Math.round(ms / 1000)}초`);
  const link = (demoUrl, ep) => `${(demoUrl || '').replace(/#.*$/, '')}#ep-${ep.id}`;
  const count = (r) => r.groups.reduce((s, g) => s + g.alerts.length, 0);

  // 1차 메시지: 규칙 판정 (AI 조사 전)
  function ruleMessage(ep, r, { aiPending = true } = {}) {
    const head = `${ICON[r.verdict] || ''} ${r.verdict} · ${r.groups.map((g) => `${S(g.service)} ${g.alerts.length}`).join(', ') || '알람 없음'}`;
    if (r.verdict === '무시') {
      return { text: `${r.verdict}: ${r.ignoreReason}`, blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*${head}*\n${r.ignoreReason}이라 규칙으로 무시해요. 호출하지 않아요.` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `규칙 판정 ${sec(r.ruleMs)} · ${ep.title}` }] }] };
    }
    return {
      text: `${r.verdict}: ${ep.title} (알람 ${count(r)}건)`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*${head}*\n${ep.title} · 알람 ${count(r)}건을 묶음 ${r.groups.length}개로 정리했어요.` } },
        { type: 'section', fields: [
          { type: 'mrkdwn', text: `*사용자 영향*\n${r.rule.impact ? '있음' : '없음'}` },
          { type: 'mrkdwn', text: `*긴급성*\n${r.rule.urgent ? '있음' : '없음'}` },
          { type: 'mrkdwn', text: `*근거*\n${r.rule.urgencyText}` },
          { type: 'mrkdwn', text: `*임시 담당*\n${r.owner || '-'} (처음 울린 서비스 기준)` }] },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `규칙 판정 ${sec(r.ruleMs)}${aiPending ? ' · AI가 원인·담당자·조치를 조사 중이에요. 결과는 이어서 보내요' : ''}` }] },
      ],
    };
  }

  // 2차 메시지: AI 조사 결과 (승인 요청) 또는 실패 시 규칙 판정만 적용
  function aiMessage(ep, r, { demoUrl = '' } = {}) {
    const url = link(demoUrl, ep);
    if (r.aiFailed) {
      return { text: `AI 조사 실패, 규칙 판정만 적용: ${r.verdict}`, blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*:warning: AI 조사 실패, 규칙 판정만 적용*\n판정 *${r.verdict}* 는 그대로예요. 원인·담당자는 처음 울린 서비스 기준이라 틀릴 수 있어요.` } },
        { type: 'section', fields: [
          { type: 'mrkdwn', text: `*실패 사유*\n${r.aiFailKind}` },
          { type: 'mrkdwn', text: `*호출 담당*\n${r.owner || '-'}` },
          { type: 'mrkdwn', text: `*추정 원인*\n${r.root || '-'}` },
          { type: 'mrkdwn', text: `*런북 기본 조치*\n${A[r.action.type]}` }] },
        { type: 'actions', elements: [{ type: 'button', action_id: 'open', text: { type: 'plain_text', text: '직접 확인하기' }, url }] },
        { type: 'context', elements: [{ type: 'mrkdwn', text: r.aiElapsedMs != null ? `AI ${sec(r.aiElapsedMs)} 뒤 중단 · ${r.aiError}` : `AI 응답 없음 · ${r.aiError}` }] }] };
    }
    if (r.aiSkipped || !r.action) return null;
    const act = `${S(r.root)} ${A[r.action.type] || r.action.type}`;
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: `*:mag: AI 조사 결과 · ${r.verdict}*\n${r.summary}` } },
      { type: 'section', fields: [
        { type: 'mrkdwn', text: `*원인 서비스*\n${r.root}` },
        { type: 'mrkdwn', text: `*호출 담당*\n${r.owner}` },
        { type: 'mrkdwn', text: `*추천 조치*\n${act}` },
        { type: 'mrkdwn', text: `*안 되면 다음*\n${A[r.fallback] || '-'}` }] },
      { type: 'section', text: { type: 'mrkdwn', text: `*근거*\n• ${r.rootEvidence}${r.checklist ? `\n• 사용자 영향: ${r.checklist.user_impact.evidence}` : ''}` } },
    ];
    if (r.review) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `:eyes: ${r.floorNote}` } });
    if (r.verdict === '즉시 호출') {
      blocks.push({ type: 'actions', elements: [
        { type: 'button', action_id: 'approve', style: 'primary', text: { type: 'plain_text', text: `승인: ${act}` }, url },
        { type: 'button', action_id: 'alt', text: { type: 'plain_text', text: '다른 조치' }, url },
        { type: 'button', action_id: 'reject', style: 'danger', text: { type: 'plain_text', text: '거절' }, url }] });
    } else {
      blocks.push({ type: 'actions', elements: [{ type: 'button', action_id: 'open', text: { type: 'plain_text', text: '근무 시간에 확인' }, url }] });
    }
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `AI 조사 ${r.elapsedMs != null ? sec(r.elapsedMs) : '(녹화본)'} · 도구 조회 ${(r.calls || []).length}회 · 실행은 온콜 승인 후에만 · 되돌릴 수 있는 조치만` }] });
    return { text: `AI 조사 결과: ${r.root} · ${act} 승인 요청`, blocks };
  }

  const api = { ruleMessage, aiMessage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SlackMsg = api;
})(typeof window !== 'undefined' ? window : globalThis);
