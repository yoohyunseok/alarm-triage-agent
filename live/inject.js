// 장애 넣기 (시연용). VM의 SSH 창에서:
//   node live/inject.js deploy    ← 주문 서비스 '나쁜 배포'(checkout v2, 주문마다 2초 지연)
//   node live/inject.js runaway   ← 환율 서비스 안에 CPU 폭주 프로세스
//   node live/inject.js reset     ← 모든 서비스 처음 상태로
// 공개 웹에는 장애 넣기 기능을 두지 않는다 (아무나 못 넣게). VM에 SSH로 들어온 사람만 쓸 수 있다.
const ops = require('./ops.js');
const what = process.argv[2];
const jobs = {
  deploy: () => ops.deploy('checkoutservice', 'v2', '주문 검증 단계 추가 (v2)'),
  runaway: () => ops.injectRunaway('currencyservice', 3),
  reset: () => ops.reset({}),
};
if (!jobs[what]) { console.log('사용: node live/inject.js deploy | runaway | reset'); process.exit(1); }
jobs[what]().then((r) => console.log('완료:', r.command, r.ms != null ? `(${r.ms}ms)` : '')).catch((e) => { console.error('실패:', e.message); process.exit(1); });
