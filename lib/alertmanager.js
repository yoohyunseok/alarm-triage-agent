// Prometheus Alertmanager 웹훅 어댑터
// Alertmanager는 알람을 정해진 모양의 JSON(webhook v4)으로 보낸다. 이 파일은 그 모양 ↔ 에이전트 내부 알람 모양을 바꾼다.
// Prometheus를 쓰는 회사라면 Alertmanager 설정의 receiver에 이 에이전트 주소(/alertmanager)만 넣으면 알람이 들어온다.
// 형식 참고: https://prometheus.io/docs/alerting/latest/configuration/#webhook_config
const crypto = require('crypto');
const Core = require('../core.js');

const BUCKET_S = 30; // 내부 알람의 시간 칸(30초)
const ZERO_TIME = '0001-01-01T00:00:00Z'; // Alertmanager가 '아직 안 끝남'을 표시하는 값
const str = (v) => (v == null ? '' : String(v));
const num = (v) => (v === '' || v == null || isNaN(+v) ? null : +v);
const fingerprint = (labels) => crypto.createHash('sha1').update(JSON.stringify(Object.keys(labels).sort().map((k) => [k, labels[k]]))).digest('hex').slice(0, 16);

// 내부 알람 → Alertmanager 웹훅 JSON (scripts/send_alert.js가 Alertmanager 역할을 할 때 씀)
function toWebhook(alerts, { receiver = 'alarm-agent', dataset, externalURL = 'http://alertmanager.example:9093' } = {}) {
  const am = alerts.map((a) => {
    const labels = Object.fromEntries(Object.entries({ ...a.labels, ...(dataset ? { dataset } : {}) }).map(([k, v]) => [k, str(v)]));
    return {
      status: a.status || 'firing',
      labels,
      annotations: {
        summary: str(a.annotations.summary), value: str(a.annotations.value), unit: str(a.annotations.unit),
        ...(a.annotations.ratio != null ? { ratio: str(a.annotations.ratio) } : {}),
        firing_buckets: str(a.annotations.firingBuckets || 0), fired_at: str(a.firedAt),
      },
      startsAt: a.startsAt, endsAt: ZERO_TIME,
      generatorURL: `http://prometheus.example:9090/graph?g0.expr=${encodeURIComponent(labels.alertname + '{service="' + labels.service + '"}')}`,
      fingerprint: fingerprint(labels) + (a.bucket != null ? a.bucket.toString(16) : ''),
    };
  });
  const common = am.length ? Object.fromEntries(Object.entries(am[0].labels).filter(([k, v]) => am.every((x) => x.labels[k] === v))) : {};
  return {
    version: '4', groupKey: `{}:{${Object.entries(common).map(([k, v]) => `${k}="${v}"`).join(', ')}}`, truncatedAlerts: 0,
    status: am.some((x) => x.status === 'firing') ? 'firing' : 'resolved', receiver,
    groupLabels: common.dataset ? { dataset: common.dataset } : {}, commonLabels: common, commonAnnotations: {}, externalURL, alerts: am,
  };
}

// Alertmanager 웹훅 JSON → 내부 알람. 형식이 틀리면 이유를 담아 오류를 던진다.
// 서비스 이름은 labels.service, 없으면 job·app·container 순으로 찾는다 (회사마다 라벨 이름이 달라서).
function fromWebhook(payload, { now = Date.now() } = {}) {
  if (!payload || typeof payload !== 'object') throw new Error('JSON 객체가 아님');
  if (!Array.isArray(payload.alerts)) throw new Error('alerts 배열이 없음 (Alertmanager webhook 형식이 아님)');
  const firing = [], resolved = [];
  payload.alerts.forEach((x, i) => {
    const L = { ...(payload.commonLabels || {}), ...(x.labels || {}) };
    if (!L.alertname) throw new Error(`alerts[${i}]에 labels.alertname이 없음`);
    const service = L.service || L.job || L.app || L.container;
    if (!service) throw new Error(`alerts[${i}]에 서비스 라벨(service/job/app/container)이 없음`);
    const ann = { ...(payload.commonAnnotations || {}), ...(x.annotations || {}) };
    const startsAt = x.startsAt || new Date(now).toISOString();
    const firedAt = ann.fired_at || startsAt;
    const fb = num(ann.firing_buckets);
    const a = {
      id: x.fingerprint || fingerprint(L) + i, status: x.status || 'firing',
      labels: { ...L, service, env: L.env || 'prod' },
      annotations: {
        summary: ann.summary || ann.description || `${service} ${L.alertname}`,
        value: num(ann.value), unit: ann.unit || '', ratio: num(ann.ratio),
        // 얼마나 오래 울리고 있었는지: 보낸 쪽이 알려주면 그 값, 아니면 시작 시각부터 지금까지
        firingBuckets: fb != null ? fb : Math.max(1, Math.floor((now - new Date(startsAt).getTime()) / (BUCKET_S * 1000))),
      },
      startsAt, firedAt, generatorURL: x.generatorURL || '',
    };
    (a.status === 'resolved' ? resolved : firing).push(a);
  });
  // 시간 칸 번호: 가장 이른 알람 기준 30초 단위 (묶기·정렬용)
  const t0 = Math.min(...firing.map((a) => new Date(a.firedAt).getTime()));
  firing.forEach((a) => { a.bucket = Math.round((new Date(a.firedAt).getTime() - t0) / (BUCKET_S * 1000)); });
  const dataset = (payload.commonLabels || {}).dataset || (firing[0] && firing[0].labels.dataset) || null;
  return { alerts: firing, resolved, dataset, receiver: payload.receiver || '', groupKey: payload.groupKey || '' };
}

// 웹훅 알람으로 사건(episode)을 만든다.
// - 알람 자체(이름·서비스·환경·점검·값)는 웹훅에서 온 것을 쓴다.
// - AI가 조회할 지표·로그·트레이스·배포 기록은 '데이터 원천'에서 가져온다. 실제 회사라면 Prometheus·Jaeger·배포 시스템 API,
//   이 데모에서는 dataset 라벨이 가리키는 저장된 사례(RCAEval RE2 또는 설계 시나리오)다.
function episodeFromWebhook(payload, { loadDataset, now } = {}) {
  const w = fromWebhook(payload, { now });
  if (!w.alerts.length) return { webhook: w, episode: null };
  const L = w.alerts[0].labels;
  const ds = w.dataset && loadDataset ? loadDataset(w.dataset) : null;
  const base = ds ? Core.buildEpisode(ds.caseData, ds.scenario) : null;
  const meta = {
    ...(base ? base.meta : { deploys: [], dropMetrics: [], extraCause: null }),
    env: L.env || 'prod',
    maintenance: w.alerts.some((a) => a.labels.maintenance === 'true'),
    test: w.alerts.every((a) => a.labels.alertname.startsWith('[TEST]') || a.labels.test === 'true'),
  };
  const episode = {
    id: base ? base.id : 'am_' + Date.now(), kind: base ? base.kind : 'webhook', title: base ? base.title : `${L.service} ${L.alertname}`,
    caseData: base ? base.caseData : { services: {}, traces: {}, edges: [], logs: {}, bucket_s: BUCKET_S, n: 0 },
    meta, alerts: w.alerts, truth: base ? base.truth : null, ref: base ? base.ref : null, source: 'alertmanager', hasData: !!base,
  };
  return { webhook: w, episode };
}

module.exports = { toWebhook, fromWebhook, episodeFromWebhook, ZERO_TIME };
