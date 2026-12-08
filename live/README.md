# 실제 환경 실행 (live)

데모의 '모의 실행'을 보완하려고, Online Boutique를 직접 띄우고 장애를 진짜로 넣은 뒤 AI 제안을 승인하면 진짜로 조치하고 실제 지표로 회복을 판정한다.

| 파일 | 역할 |
|---|---|
| `env/build.sh` | 소스에서 서비스 이미지 빌드 (checkout v2 = 주문마다 2초 지연되는 '나쁜 배포') |
| `env/compose.yaml` | 서비스 8개 + redis + Jaeger(트레이스) + 환율 서비스 앞 부하 분산기(Envoy) 실행 설정. 서비스 버전은 `<서비스>_VERSION`, 환율 CPU 한도는 `CURRENCY_CPUS` |
| `env/envoy/currency-lb.yaml` | 부하 분산기 설정: 복제본을 DNS로 2초마다 찾아 골고루 나눔, 준비 확인·재시도 |
| `collector.js` | 가짜 사용자 부하 + 30초 단위 수집(Jaeger 트레이스, docker stats, docker logs) → RE2 사례와 같은 모양으로 변환 |
| `ops.js` | 실제 조치: 롤백(이전 버전 이미지로 교체), 재시작, 스케일아웃. 장애 주입(배포, 폭주 프로세스) |
| `run.js` | 한 번의 실행: 평소 3분 측정 → 장애 주입 → 알람 → AI 조사(기존 `lib/agent.js` 그대로) → 승인 → 실제 조치 → 회복 판정 |
| `../scripts/build_live.js` | `data/live/*.json` → `data/live.js` (화면 '실제 환경 실행' 탭이 읽음) |

실행 (Linux, Docker 필요):
```
bash live/env/build.sh && (cd live/env && docker compose up -d)
node live/run.js deploy      # 사례 2: 배포 직후 지연 → 롤백
node live/run.js runaway     # 환율 서비스 CPU 폭주 → 재시작
node live/run.js traffic     # 트래픽 4배 급증 → 스케일아웃 (환율 CPU 한도 0.12코어)
node scripts/build_live.js
```

회복 기준은 '알람 판정 기준 보완 설계안' 표를 따른다.
- 보통: 사용자 응답 시간 p90(1분 단위)이 평소의 120%와 +10ms 중 큰 값 이하로 3분 연속. (평소가 20ms 안팎이라 120%만으로는 측정 흔들림보다 좁음)
- 트래픽 급증 중(요청 수가 평소 2배 이상인 상태가 3분 지속): 평소로 못 돌아가므로 알람 해제 기준(평소 1.5배와 +50ms 중 큰 값 미만 3분 연속)으로 대신.
- 5xx는 1% 미만. 6분 안에 회복 못 하면 다음 조치를 제안한다.
- 평소 값은 컨테이너 예열 2분을 버리고 그다음 3분으로 잰다.

알아 둘 점
- Online Boutique 원본 checkout은 환율 변환 호출에서 트레이스 연결을 끊는다(context.TODO). 그래서 checkout에서 시작한 트레이스도 따로 가져와 호출 관계를 채운다. 이걸 안 하면 AI가 트래픽 급증 원인을 checkout으로 착각했다(3회 연속).
- 롤백·재시작 기록(12/8 14시대)은 부하 분산기를 넣기 전에 찍었다. 트래픽 급증 기록부터 부하 분산기가 있다.
- 스케일아웃 순간 3~4초 동안 오류(약 6%)가 난다. 새 복제본이 준비되기 전에 요청을 받기 때문이고, 실제 결과라 그대로 둔다.
기록 실행에서 '온콜 승인'은 운영자가 대신 눌렀고, 화면에서는 그 기록을 재생한다.
