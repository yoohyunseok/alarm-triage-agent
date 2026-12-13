// 온콜 로그인: .env의 ONCALL_PASSWORD 하나로 로그인 → 서명된 httpOnly 쿠키 세션
// - 비밀번호·서명키는 코드와 Git에 두지 않는다. 서명키(SESSION_SECRET)가 .env에 없으면 서버를 켤 때마다 새로 만든다(재시작하면 다시 로그인).
// - verify(pw)를 넣으면 비밀번호 대신 그 함수로 확인 (공개 데모의 심사용 계정: 해시만 코드에 둠)
// - 로그인 실패는 IP마다 10분에 5번까지. 넘으면 잠시 막는다.
const crypto = require('crypto');

const COOKIE = 'oncall';
const TTL_MS = 12 * 3600e3;
const LIMIT = { max: 5, windowMs: 10 * 60e3 };

function makeAuth({ password = process.env.ONCALL_PASSWORD || '', verify = null, secret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'), secure = false, now = Date.now } = {}) {
  const fails = new Map(); // ip → [실패 시각]
  const hmac = (s) => crypto.createHmac('sha256', secret).update(s).digest('base64url');
  const sameText = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };

  function blocked(ip) {
    const xs = (fails.get(ip) || []).filter((t) => now() - t < LIMIT.windowMs);
    fails.set(ip, xs);
    return xs.length >= LIMIT.max;
  }
  // 로그인 시도 → { ok, cookie } 또는 { ok: false, status, error }
  function login({ name, password: pw }, ip = '') {
    if (!password && !verify) return { ok: false, status: 503, error: '온콜 로그인이 꺼져 있음 (.env에 ONCALL_PASSWORD 없음)' };
    if (blocked(ip)) return { ok: false, status: 429, error: '로그인 실패가 많아 10분 동안 막음' };
    const who = String(name || '').trim().slice(0, 20);
    if (!who) return { ok: false, status: 400, error: '이름을 입력' };
    if (!(verify ? verify(String(pw || '')) : sameText(pw || '', password))) { fails.get(ip).push(now()); return { ok: false, status: 401, error: '비밀번호가 틀림' }; }
    fails.delete(ip);
    const body = Buffer.from(JSON.stringify({ name: who, exp: now() + TTL_MS })).toString('base64url');
    return { ok: true, name: who, cookie: `${COOKIE}=${body}.${hmac(body)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${TTL_MS / 1000}${secure ? '; Secure' : ''}` };
  }
  // 요청 쿠키 → { name } 또는 null
  function session(req) {
    const raw = String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
    if (!raw) return null;
    const [body, sig] = raw.slice(COOKIE.length + 1).split('.');
    if (!body || !sig || !sameText(sig, hmac(body))) return null;
    try { const s = JSON.parse(Buffer.from(body, 'base64url').toString()); return s.exp > now() ? { name: s.name } : null; } catch { return null; }
  }
  const logoutCookie = () => `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
  return { login, session, logoutCookie, enabled: !!password || !!verify };
}

module.exports = { makeAuth };
