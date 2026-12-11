// 회복 판정 (live/run.js와 알람 수신 서버가 같이 씀)
// 기준은 '알람 판정 기준 보완 설계안' 표를 따른다.
// - 보통: 사용자 응답 시간 p90(1분 단위)이 평소의 120%와 +10ms 중 큰 값 이하로 3분 연속
// - 트래픽 급증 중: 평소로 못 돌아가므로 알람 해제 기준(평소 1.5배와 +50ms 중 큰 값 미만 3분 연속)으로 대신
// - 5xx는 1% 미만. 6분 안에 회복 못 하면 다음 조치를 제안한다.
const RECOVER = { ratio: 1.2, minMarginMs: 10, minutes: 3, giveUpMin: 6 };
const limitOf = (base) => Math.round(Math.max(base * RECOVER.ratio, base + RECOVER.minMarginMs));
const surgeLimitOf = (base) => Math.round(Math.max(base * 1.5, base + 50));
const q = (arr, p) => { if (!arr.length) return null; const b = [...arr].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(p * b.length))]; };

// 1분 창마다 기준을 넘는지 표시하고, 3분 연속 통과한 첫 창의 번호(passed)를 돌려준다. 못 찾으면 null
// wins: [{ from, to, p90_ms, err_pct, n, surge }]
function judgeWindows(wins, baseP90) {
  const out = wins.map((w) => {
    const limit = w.surge ? surgeLimitOf(baseP90) : limitOf(baseP90);
    return { ...w, limit, ok: w.p90_ms != null && (w.surge ? w.p90_ms < limit : w.p90_ms <= limit) && (w.err_pct || 0) < 1 };
  });
  let run = 0, passed = null;
  out.forEach((w, k) => { run = w.ok ? run + 1 : 0; if (run === RECOVER.minutes && passed == null) passed = k; });
  return { wins: out, passed };
}

// 회복 못 했을 때 다음 조치: AI 제안 → AI 대체 조치 → 롤백 → 재시작 중 아직 안 해 본 것
function nextAction(judged, tried) {
  const done = new Set(tried);
  return [judged.action && judged.action.type, judged.fallback, 'rollback', 'restart'].find((x) => x && x !== 'none' && !done.has(x)) || null;
}

// 서버에서 실제 조치 뒤 회복 확인: sample()로 사용자 요청 응답 시간을 모아 1분 창마다 판정한다.
// sample(): { ms, err } 하나를 돌려주는 함수 (기본은 FRONTEND_URL에 GET 한 번). 트래픽 급증 여부는 여기서 알 수 없어 보통 기준만 쓴다.
// live(): 감시기가 30초마다 보낸 측정값 [{ at, p90_ms, err_pct }]을 돌려주는 함수 (선택).
//   '평소'도 감시기 값으로 쟀으므로, 1분 창 안에 감시기 값이 있으면 그 값으로 판정한다 (같은 방법으로 재야 비교가 맞음).
//   창 안에 감시기 값이 없을 때만(감시기를 껐을 때 등) 직접 잰 값(sample)으로 대신한다.
// minuteMs·everyMs는 테스트에서 줄이려고 둔 값
async function watch({ baseP90, sample = probeFrontend, live = null, minuteMs = 60e3, everyMs = 5e3, onMinute } = {}) {
  const t0 = Date.now(), samples = [], wins = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let nextCut = t0 + minuteMs;
  while (Date.now() - t0 < RECOVER.giveUpMin * minuteMs) {
    try { samples.push({ t: Date.now(), ...(await sample()) }); } catch (e) { samples.push({ t: Date.now(), ms: null, err: true }); }
    if (Date.now() >= nextCut) {
      const w = samples.filter((s) => s.t >= nextCut - minuteMs && s.t < nextCut);
      const ms = w.map((s) => s.ms).filter((x) => x != null);
      const lw = live ? (live() || []).filter((s) => s.at > nextCut - minuteMs && s.at <= nextCut && s.p90_ms != null) : [];
      wins.push(lw.length
        ? { from: nextCut - minuteMs, to: nextCut, p90_ms: q(lw.map((s) => s.p90_ms), 0.9), err_pct: Math.max(...lw.map((s) => s.err_pct || 0)), n: lw.length, surge: false, src: 'watcher' }
        : { from: nextCut - minuteMs, to: nextCut, p90_ms: q(ms, 0.9), err_pct: w.length ? Math.round((1000 * w.filter((s) => s.err).length) / w.length) / 10 : null, n: w.length, surge: false, src: 'probe' });
      nextCut += minuteMs;
      const j = judgeWindows(wins, baseP90);
      if (onMinute) onMinute(j.wins[j.wins.length - 1]);
      if (j.passed != null) return { recovered: true, wins: j.wins, passedAt: j.wins[j.passed].to, limit: limitOf(baseP90) };
    }
    await sleep(everyMs);
  }
  return { recovered: false, wins: judgeWindows(wins, baseP90).wins, limit: limitOf(baseP90) };
}

async function probeFrontend() {
  const t = Date.now();
  const r = await fetch(process.env.FRONTEND_URL || 'http://localhost:8080', { signal: AbortSignal.timeout(15000) });
  await r.arrayBuffer();
  return { ms: Date.now() - t, err: r.status >= 500 };
}

module.exports = { RECOVER, limitOf, surgeLimitOf, judgeWindows, nextAction, watch, probeFrontend };
