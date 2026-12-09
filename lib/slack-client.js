// Slack 보내기·고치기·답글. 설정에 따라 방법이 다르다.
// - 봇 토큰(SLACK_BOT_TOKEN) + 채널(SLACK_CHANNEL): chat.postMessage로 보내고 받은 ts로 같은 메시지 고치기(chat.update)·스레드 답글
// - 웹훅(SLACK_WEBHOOK_URL)만: 보내기만 됨. 고치기·답글은 Slack에서 버튼을 한 번 누른 뒤 받은 response_url로만 가능
// - 둘 다 없음: 보내지 않고 감사 기록에만 남김
// Slack 버튼 요청 확인(verifyRequest): Slack이 서명 키(SLACK_SIGNING_SECRET)로 서명한 요청만 받는다.
const crypto = require('crypto');

function makeSlackClient({ token = process.env.SLACK_BOT_TOKEN, channel = process.env.SLACK_CHANNEL, webhookUrl = process.env.SLACK_WEBHOOK_URL, fetchFn = (...a) => fetch(...a) } = {}) {
  const bot = !!(token && channel);
  async function postJson(url, body, headers = {}) {
    const r = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    if (!r.ok || (json && json.ok === false)) throw new Error(`Slack ${r.status} ${(json && json.error) || text.slice(0, 120)}`);
    return json || {};
  }
  const api = (method, body) => postJson(`https://slack.com/api/${method}`, body, { Authorization: `Bearer ${token}` });

  // 새 메시지 → { ts, channel } (봇) / {} (웹훅) / { skipped }
  async function post(msg) {
    if (bot) { const j = await api('chat.postMessage', { channel, ...msg }); return { ts: j.ts, channel: j.channel }; }
    if (webhookUrl) { await postJson(webhookUrl, msg); return {}; }
    return { skipped: 'Slack 설정 없음 (화면 출력만)' };
  }
  // 같은 메시지 고치기. ref = { channel, ts, responseUrl }
  async function update(ref, msg) {
    if (bot && ref && ref.ts) { await api('chat.update', { channel: ref.channel || channel, ts: ref.ts, ...msg }); return {}; }
    if (ref && ref.responseUrl) { await postJson(ref.responseUrl, { replace_original: true, ...msg }); return {}; }
    return { skipped: '고칠 메시지 정보 없음 (봇 토큰 없이 웹훅으로 보냄)' };
  }
  // 스레드 답글
  async function reply(ref, msg) {
    if (bot && ref && ref.ts) { const j = await api('chat.postMessage', { channel: ref.channel || channel, thread_ts: ref.ts, ...msg }); return { ts: j.ts }; }
    if (ref && ref.responseUrl) { await postJson(ref.responseUrl, { replace_original: false, response_type: 'in_channel', ...msg }); return {}; }
    return { skipped: '답글 달 메시지 정보 없음' };
  }
  // 누른 사람에게만 보이는 안내 (예: 이미 처리됨)
  async function notify(responseUrl, text) {
    if (!responseUrl) return { skipped: 'response_url 없음' };
    await postJson(responseUrl, { response_type: 'ephemeral', replace_original: false, text });
    return {};
  }
  return { post, update, reply, notify, mode: bot ? 'bot' : webhookUrl ? 'webhook' : 'off' };
}

// Slack 요청 서명 확인: v0=HMAC(서명 키, "v0:시각:본문"), 5분 넘은 요청은 거절
function verifyRequest({ headers, body, secret = process.env.SLACK_SIGNING_SECRET, now = Date.now() }) {
  if (!secret) return false;
  const ts = headers['x-slack-request-timestamp'], sig = headers['x-slack-signature'];
  if (!ts || !sig || Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const mine = 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
  return mine.length === sig.length && crypto.timingSafeEqual(Buffer.from(mine), Buffer.from(sig));
}

module.exports = { makeSlackClient, verifyRequest };
