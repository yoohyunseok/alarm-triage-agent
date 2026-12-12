# 🚨 장애 알람 1차 판별 AI 에이전트

> 새벽에 쏟아지는 장애 알람을 AI 에이전트가 먼저 살펴보고,
> **진짜 깨워야 할 알람만 골라 원인 서비스의 담당자에게 넘기고, 되돌릴 수 있는 조치까지 준비**합니다.
> 실행 버튼은 언제나 사람이 누릅니다.

ENSAPIA 채용 연계 공모전 (개발 트랙) · 주제: *AI 에이전트로 서비스 운영 업무 개선하기*

**▶ 데모: https://alarm-agent-demo.onrender.com**
(무료 서버라 한동안 접속이 없으면 잠듭니다. 처음 열 때 1분쯤 걸릴 수 있습니다. 공개 데모는 기록을 재생하며, 실제 조치는 실행하지 않습니다.)

- [시연 영상 (2분 31초)](https://drive.google.com/file/d/1S3OxtHADR24K-7dObmIv3lS_Gs6fYp-u/view)
- [프로젝트 소개 PDF](https://drive.google.com/file/d/1OuNaWYoHa4LmgzkhNnr-2-Y9nAQr3lC_/view)

---

## 📌 한눈에 보기

| | 단순 임계값 알람 | **AI 에이전트** |
|---|:---:|:---:|
| 온콜 호출 건수 | 715건 | **24건** |
| 놓친 장애 | 0건 | **0건** |
| 원인 서비스(담당자) 정답률 | 20/29 (69%) | **28/29 (97%)** |
| 직접 설계 시나리오 판정 일치 | - | **8/8** |

*RCAEval RE2 장애 주입 사례 30건 + 직접 설계 시나리오 8건, 알람 715건 기준.*

호출은 약 30분의 1로 줄이면서 실제 장애는 하나도 놓치지 않았고, 알람이 먼저 울린 서비스가 아니라 **진짜 원인 서비스**의 담당자를 부르는 비율이 크게 올랐습니다.

---

## 🤔 왜 이 업무인가

- 운영팀은 알람이 너무 많아서, 대부분 쓸모없는 알람을 **사람이 새벽에 직접** 걸러 냅니다.
- 잦은 호출은 피로를 쌓고, 결국 진짜 알람까지 무시하게 만듭니다.
  Google SRE는 *"모든 호출은 사람이 조치할 수 있는 것이어야 한다"* 고 말합니다.
- 알람은 보통 **증상이 보인 서비스**에서 울리지만, 진짜 원인은 그 뒤에서 호출되는 다른 서비스인 경우가 많습니다.
  잘못된 담당자를 깨우면 복구가 늦어집니다.

**근거 자료**
- [Google SRE Book 6장 · Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/)
- [우아한형제들 기술블로그 · 우아~한 장애대응 (2021)](https://techblog.woowahan.com/4886/)

---

## ⚙️ 어떻게 동작하나

```mermaid
flowchart LR
    A[알람 수신] --> B[규칙: 중복 묶기<br/>테스트 알람 거르기]
    B --> C[규칙: 판정 하한선<br/>사용자 영향 + 긴급성]
    C --> D[AI: 지표·로그·트레이스 조회로<br/>원인 서비스 추적]
    D --> E[AI: 담당자 지정<br/>조치 준비 + 근거 작성]
    E --> F{온콜 담당자}
    F -->|승인| G[조치 실행]
    F -->|다른 조치| G
    F -->|거절| H[종료]
    G --> I{지표 회복?}
    I -->|예| J[완료]
    I -->|아니오| E
```

### 규칙과 AI의 역할 나누기

| 규칙이 하는 일 (항상 같은 결과) | AI(LLM)가 하는 일 (조사와 판단) |
|---|---|
| 같은 서비스 10분 안의 반복 알람을 하나로 묶기 | 지표·로그·트레이스를 직접 조회해 원인 서비스 추적 |
| 개발 환경·점검 중 테스트 알람 거르기 | 원인 서비스의 담당자 지정 |
| 판정 하한선: 규칙상 '즉시 호출'이면 AI가 낮출 수 없음 | 런북·배포 기록을 보고 조치 선택, 근거 작성 |

AI의 '자기 확신도'는 판정에 쓰지 않습니다. 판정 기준은 규칙이 지키고, AI는 사람이 하던 조사를 대신합니다.

### 판정 기준

| 판정 | 조건 |
|---|---|
| 🔴 **즉시 호출** | 사용자 영향 **그리고** 긴급성이 모두 있음 |
| 🟡 **대시보드** | 그 외 (근무 시간에 확인) |
| ⚪ **무시** | 개발 환경·점검 중 테스트 알람 |

- **사용자 영향**: 사용자 요청 경로에서 응답 시간 p90이 평소의 2배 이상이면서 +100ms 이상, 또는 5xx 에러율 1% 이상이 1분 지속
- **긴급성**: 사용자 영향이 5분 이상 이어짐(5xx 10% 이상이면 바로), 또는 메모리·CPU가 1시간 안에 한도에 도달할 속도
- 지표가 비어 있으면 '영향 있음'으로 보고 안전하게 판정합니다.

### 조치 범위

- 되돌릴 수 있는 조치만 실행 대상: **재시작 · 스케일아웃 · 직전 버전 롤백**
- AI는 준비만 하고, 온콜 담당자가 **승인 / 다른 조치 / 거절** 중 하나를 고릅니다.
- 실행 후 지표가 회복되는지 확인하고, 6분 안에 회복되지 않으면 다음 조치를 제안합니다.
- 되돌리기 어려운 조치는 제안만 합니다.

---

## 🧪 실제 환경에서도 해 봤습니다

실험 데이터 검증을 보완하려고, 쇼핑몰 예제 서비스(Online Boutique)를 직접 띄우고 장애를 진짜로 넣었습니다.
AI 제안을 승인하면 실제로 조치하고, 실제 지표로 회복을 확인합니다.

| 실험 | 넣은 장애 | AI가 찾은 원인 | 조치 | 결과 |
|---|---|---|---|---|
| 배포 직후 지연 | 주문마다 2초 늦어지는 '나쁜 배포' | checkout 서비스 | 직전 버전 롤백 | 회복 |
| CPU 폭주 | 환율 서비스에 폭주 프로세스 | currency 서비스 | 스케일아웃 → 미회복이라 재시작 | 회복 |
| 트래픽 급증 | 사용자 요청 4배 | currency 서비스 | 스케일아웃 | 회복 |

12/12에는 감시부터 회복까지 이어서 시연했습니다. 나쁜 배포로 주문이 약 2초 걸리자, 사용자 영향이 5분 이어진 시점에 '즉시 호출'로 판정해 Slack에 알렸습니다. AI는 약 30초 뒤 checkout 배포를 원인으로 짚고 롤백을 제안했고, 승인 4분 뒤 회복을 확인했습니다.

자세한 내용은 [`live/README.md`](live/README.md)를 보세요.

---

## 🚀 실행 방법

**필요한 것:** Node.js 18 이상 (AI 재조사를 할 때만 Gemini API 키)

```bash
# 1. 테스트 (API 키 없이 동작)
npm test

# 2. 웹사이트 열기 → http://localhost:8787
node server.js
```

설치할 패키지는 없습니다. 로그인하지 않은 화면은 미리 녹화해 둔 AI 조사 기록을 재생하므로, **API 키 없이도** 전체 흐름을 볼 수 있습니다.

<details>
<summary><b>AI로 다시 조사하기 (Gemini 키 필요)</b></summary>

1. `.env.example`을 복사해 `.env`로 이름을 바꾸고 키를 넣습니다.
   ```
   GEMINI_API_KEY=여기에_AI_Studio_키
   LLM_PROVIDER=gemini
   GEMINI_MODEL=gemini-3.5-flash-lite
   ```
2. 조사를 실행합니다.
   ```bash
   node scripts/record.js --redo          # 전체 다시 조사
   node scripts/record.js <사례 id>        # 특정 사례만
   node scripts/build_bundle.js           # 화면용 데이터 다시 묶기
   ```

Gemini 무료 한도가 차면 다른 무료 모델로 자동으로 넘어갑니다.
</details>

<details open>
<summary><b>현업 도구에 붙이기: Prometheus Alertmanager → 에이전트 → Slack</b></summary>

실제 회사는 Prometheus가 지표를 보고 알람을 만들고, Alertmanager가 그 알람을 Slack 등으로 보냅니다. 이 에이전트는 **Alertmanager 웹훅 형식을 그대로 받습니다.** Alertmanager 설정에 주소 한 줄만 추가하면 붙습니다.

```yaml
# alertmanager.yml
receivers:
  - name: alarm-agent
    webhook_configs:
      - url: http://<에이전트 서버>:8787/alertmanager
```

```bash
node server.js                                      # 알람 수신 서버 + 데모 화면 (http://localhost:8787)
node scripts/send_alert.js S1_deploy_rollback       # Alertmanager 대신 저장된 사례 알람을 웹훅으로 보내 보기
node scripts/send_alert.js S8_unrelated_deploy --ai-off   # AI가 실패해도 규칙 판정으로 알림이 가는지
node scripts/send_alert.js S1_deploy_rollback --print     # 보내는 웹훅 JSON 보기
```

알람이 들어오면 ① 규칙 판정(즉시 호출/대시보드)이 1초 안에 나와 **Slack 1차 알림**이 가고, ② AI가 원인·담당자·조치를 조사해 **AI 결과와 '자세히 보기에서 승인' 링크**를 이어서 보냅니다(봇 토큰이면 같은 메시지에 덧붙이고, 웹훅이면 AI 결과만 새 메시지로). 승인은 Slack이 아니라 웹 상세 화면에서만 합니다. AI가 180초 안에 답하지 않거나 오류·무료 한도 초과면 **"AI 조사 실패, 규칙 판정만 적용"** 으로 알립니다. 알람 수신·판정·Slack 전송·AI 결과는 `data/audit.jsonl`에 감사 기록으로 남습니다.

- Slack 연결: 봇 토큰(`SLACK_BOT_TOKEN` + `SLACK_CHANNEL`)이면 AI 결과를 같은 메시지에 덧붙이고, 웹에서 승인·실행·회복이 일어나면 상태만 알립니다(예: "승인됨 · 김OO · 14:51 · 롤백 실행" 메시지 갱신, 실행·회복 확인 스레드 답글). 웹훅(`SLACK_WEBHOOK_URL`)만 있으면 1차 알림과 AI 결과를 보내기만 하고, 승인·회복 상태는 알리지 않습니다. 둘 다 비우면 화면 출력만 합니다.
- **Slack은 알림과 진입점만** 맡습니다. 메시지에는 승인·다른 조치·거절 버튼이 없고 '자세히 보기에서 승인' 링크(웹 상세 페이지 `/incidents/:id`)만 있습니다. 실제 조치 승인, 감사 로그, 위험 근거 확인은 웹 상세 화면 한 곳에 모읍니다. Slack 앱 Interactivity(`<PUBLIC_BASE_URL>/slack/actions`, `SLACK_SIGNING_SECRET`)는 선택이며, 버튼 요청이 와도 아무것도 실행하지 않고 '자세히 보기'로 안내만 합니다.
- 웹사이트: `/` 장애 목록, `/incidents/:id` 장애 상세, `/verify` 검증 결과, `/index.html` 초기 데모 화면(보관용). 로그인하지 않으면 데모 모드(기록 재생, 이 브라우저에서만), `ONCALL_PASSWORD`로 로그인한 온콜만 실제 조치를 실행합니다. 상세 화면의 **승인 전 확인**에서 영향·근거·위험·권한과 실행될 명령을 보고 승인하며, 여러 명이 동시에 눌러도 먼저 누른 한 명만 적용됩니다(`data/state/incidents.json`). 장애별 **감사 로그**(알람 수신, Slack 전송, 상세 화면 조회, 결정, 실행 명령과 결과, 회복 판정)는 `data/state/incidents-audit.jsonl`에 추가만 되고, 상세 화면의 '진행 기록 (감사 로그)'로 보입니다. 데모 재생은 서버에 기록하지 않습니다. 프록시(Caddy 등) 뒤에서는 `TRUST_PROXY=1`.
- AI가 조회하는 지표·로그·트레이스는 저장된 사례나 감시기(`live/watch.js`)가 알람 순간에 남긴 스냅숏(웹훅의 `dataset` 라벨)에서 가져옵니다. 실제 도입 시에는 이 부분을 Prometheus·Jaeger·배포 시스템 API 조회로 바꿉니다.
- AI 조사 시간 측정: `node scripts/measure.js` (결과 `data/timing.json`)
</details>

<details>
<summary><b>실제 환경 실험 다시 돌리기 (Linux + Docker 필요)</b></summary>

```bash
bash live/env/build.sh && (cd live/env && docker compose up -d)
node live/run.js deploy      # 배포 직후 지연 → 롤백
node live/run.js runaway     # CPU 폭주 → 스케일아웃, 미회복이면 재시작
node live/run.js traffic     # 트래픽 급증 → 스케일아웃
node scripts/build_live.js
```

Windows(WSL)에서 감시부터 승인·회복까지 이어서 시연하려면 [`deploy/wsl/setup.sh`](deploy/wsl/setup.sh)로 설치한 뒤 `deploy/gcp/demo.sh start → log → deploy` 순서로 실행합니다.
</details>

---

## 🗂️ 폴더 구조

```
alarm-agent/
├── server.js           웹사이트 + 알람 수신 서버 (Alertmanager 웹훅 → 판정 → Slack → 승인 → 조치, 감사 기록)
├── web/                웹사이트 화면 (장애 목록 · 장애 상세 · 검증 결과)
├── core.js             판정 파이프라인: 알람 묶기, 규칙 판정, 런북, 조회 도구, 모의 실행
├── re2.js              RE2 사례 → 모니터링 알람 생성
├── evaluate.js         단순 임계값 vs 에이전트 비교 지표
├── recorded.js         AI 조사 기록 (화면에서 재생)
├── test.js, test_web.js  API 키 없이 도는 테스트
├── index.html          초기 데모 화면 (보관용)
├── lib/
│   ├── agent.js        AI 조사 루프 (최대 12턴) + AI 실패 시 규칙 판정만 적용(triage)
│   ├── alertmanager.js Alertmanager 웹훅 JSON ↔ 내부 알람 변환
│   ├── incident-flow.js 알람 → Slack → AI 조사 → 승인 → 조치 → 회복 확인 흐름
│   ├── store.js, auth.js 장애 기록·감사 로그 저장, 온콜 로그인
│   ├── slack.js, slack-client.js  Slack 메시지 만들기, 보내기
│   ├── gemini.js       Gemini API 연결 (한도 초과 시 모델 자동 전환)
│   ├── claude-cli.js, mcp-tools.js  Claude로 같은 조사를 돌려 비교할 때 사용
│   └── llm.js, env.js  모델 선택, .env 읽기
├── data/
│   ├── cases/          RCAEval RE2 사례 30건 요약
│   ├── scenarios.json  직접 설계 시나리오 8건 (정답 포함)
│   ├── live/           실제 환경 실험 기록
│   └── bundle.js 등    화면용 데이터 (자동 생성)
├── live/               실제 환경 실험 코드 (Docker): 감시, 장애 넣기, 조치, 회복 판정
├── deploy/             설치·시연 스크립트 (WSL, GCP)
├── scripts/            데이터 변환, AI 조사 기록, 민감도 분석
└── docs/               배경지식 노트
```

---

## 📊 데이터

- **[RCAEval](https://github.com/phamquiluan/RCAEval) RE2 · Online Boutique** 30건
  원인 서비스 5개(checkout, currency, email, productcatalog, recommendation) × 장애 6종(CPU, 메모리, 디스크, 지연, 패킷 손실, 소켓).
  지표·로그·트레이스가 모두 있고 정답 원인이 정해져 있어 자동으로 채점할 수 있습니다.
- **직접 설계 시나리오** 8건: 배포 롤백, 개발 환경, 점검 중 테스트, 점검 중 실제 장애, 지표 수집 중단, 자원 알람만, 트래픽 급증, 관련 없는 배포가 섞인 연쇄 지연.

## ⚠️ 한계

- 실제 기업의 운영 알람은 공개되지 않아, 장애를 일부러 넣은 실험 데이터(카오스 엔지니어링 방식)로 검증했습니다.
- 사례 수가 수십 건이라 "시연용 검증" 수준입니다.
- 사례 하나의 데이터가 24분짜리라 '평소' 값은 장애 전 약 12분으로 계산합니다.
- AI도 틀릴 수 있습니다. 시나리오 8번(관련 없는 배포가 섞인 연쇄 지연)에서는 원인을 잘못 짚고 엉뚱한 롤백을 제안했고, 데모에서는 이것을 **사람이 거절하는 사례**로 보여 줍니다. 그래서 실행 결정은 항상 사람에게 남겨 둡니다.

## 🛠️ 기술

JavaScript (Node.js, 브라우저) · Google Gemini API · Python (데이터 변환) · Docker Compose · Jaeger · Envoy
