// Vercel 서버 함수: POST /api/judge { alertIds: [...] } → 판정 결과
// 알람 데이터는 서버의 시나리오에서 찾으므로, 클라이언트는 ID만 보낸다.
const { ALERTS } = require('../scenarios.js');
const Engine = require('../engine.js');
const { judge } = require('../lib/agent.js');

module.exports = async (req, res) => {
  if (req.method === 'GET') return res.status(200).json({ llm: !!process.env.ANTHROPIC_API_KEY });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST만 지원' });
  const ids = Array.isArray(req.body && req.body.alertIds) ? req.body.alertIds.slice(0, 20) : [];
  const alerts = ALERTS.filter((a) => ids.includes(a.id));
  if (!alerts.length) return res.status(400).json({ error: '알람 ID 없음' });
  const group = Engine.groupAlerts(alerts)[0];
  group.alerts = alerts; // 클라이언트가 묶은 단위 그대로
  const out = await judge(ALERTS, group);
  res.status(200).json(out);
};
