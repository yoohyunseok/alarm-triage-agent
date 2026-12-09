// 실제 조치 실행기: docker compose 명령으로 롤백·재시작·스케일아웃을 진짜로 실행하고, 장애도 진짜로 넣는다.
const { execFile } = require('child_process');
const util = require('util');
const fs = require('fs');
const path = require('path');
const run = util.promisify(execFile);
const { PROJECT } = require('./collector.js');

const ENV_DIR = process.env.REALENV_DIR || path.join(__dirname, 'env');
const STATE = path.join(ENV_DIR, 'state.json'); // 서비스별 현재 버전·복제본 수, 배포 기록
const envKey = (svc) => svc.toUpperCase().replace(/-/g, '_') + '_VERSION';

function load() { return fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE)) : { versions: {}, replicas: {}, deploys: [] }; }
function save(s) { fs.writeFileSync(STATE, JSON.stringify(s, null, 1)); }

async function compose(args, st) {
  const env = { ...process.env, ...(st.env || {}) };
  for (const [svc, v] of Object.entries(st.versions)) env[envKey(svc)] = v;
  const cmd = ['compose', '-p', PROJECT, ...args];
  const t = Date.now();
  const { stdout, stderr } = await run('docker', cmd, { cwd: ENV_DIR, env, maxBuffer: 16 << 20 });
  const shown = Object.entries(st.versions).filter(([, v]) => v !== 'v1').map(([s, v]) => `${envKey(s)}=${v} `).join('');
  return { command: `${shown}docker ${cmd.join(' ')}`, output: (stdout + stderr).trim().split('\n').slice(-6).join('\n'), ms: Date.now() - t };
}

// 배포 (장애 주입에도 씀): 새 버전으로 컨테이너를 바꿔 띄우고 배포 기록을 남긴다
async function deploy(svc, version, change) {
  const st = load();
  const prev = st.versions[svc] || 'v1';
  st.versions[svc] = version;
  const r = await compose(['up', '-d', '--no-deps', svc], st);
  st.deploys.push({ service: svc, version, previous: prev, change, at: Date.now(), rollback_ready: true });
  save(st);
  return { ...r, from: prev, to: version };
}

async function rollback(svc) {
  const st = load();
  const last = [...st.deploys].reverse().find((d) => d.service === svc && d.version === (st.versions[svc] || 'v1'));
  if (!last) throw new Error(`${svc}: 되돌릴 직전 배포 기록이 없음`);
  st.versions[svc] = last.previous;
  const r = await compose(['up', '-d', '--no-deps', svc], st);
  st.deploys.push({ service: svc, version: last.previous, previous: last.version, change: `롤백 (${last.version} → ${last.previous})`, at: Date.now(), rollback_ready: false, rollback: true });
  save(st);
  return { ...r, from: last.version, to: last.previous };
}

async function restart(svc) { return compose(['restart', svc], load()); }

async function scaleout(svc, n) {
  const st = load();
  const cur = st.replicas[svc] || 1, to = n || cur + 2; // 복제본 1 → 3
  st.replicas[svc] = to;
  const r = await compose(['up', '-d', '--no-deps', '--no-recreate', '--scale', `${svc}=${to}`, svc], st);
  save(st);
  return { ...r, from: cur, to };
}

// 실행하지 않고, 승인하면 돌아갈 명령만 문자열로 만든다 (상세 화면 '승인 전 확인'용)
function plan(type, svc) {
  const st = load();
  const versions = { ...st.versions };
  let args, note = '';
  if (type === 'rollback') {
    const last = [...st.deploys].reverse().find((d) => d.service === svc && d.version === (versions[svc] || 'v1'));
    if (!last) return { command: null, note: `${svc}: 되돌릴 직전 배포 기록이 없음` };
    versions[svc] = last.previous; args = ['up', '-d', '--no-deps', svc]; note = `${last.version} → ${last.previous}`;
  } else if (type === 'restart') args = ['restart', svc];
  else if (type === 'scaleout') { const cur = st.replicas[svc] || 1; args = ['up', '-d', '--no-deps', '--no-recreate', '--scale', `${svc}=${cur + 2}`, svc]; note = `복제본 ${cur} → ${cur + 2}`; }
  else return { command: null, note: '허용되지 않은 조치' };
  const shown = Object.entries(versions).filter(([, v]) => v !== 'v1').map(([s, v]) => `${envKey(s)}=${v} `).join('');
  return { command: `${shown}docker compose -p ${PROJECT} ${args.join(' ')}`, note };
}

async function execute(type, svc) {
  if (type === 'rollback') return rollback(svc);
  if (type === 'restart') return restart(svc);
  if (type === 'scaleout') return scaleout(svc);
  throw new Error('허용되지 않은 조치: ' + type);
}

// 장애 주입: 폭주 프로세스(CPU를 다 쓰는 프로세스)를 서비스 컨테이너 안에 띄운다. 재시작하면 사라진다.
async function injectRunaway(svc, n = 3) {
  const outs = [];
  for (let i = 0; i < n; i++) outs.push(await compose(['exec', '-d', svc, 'node', '-e', 'while(true){}'], load()));
  return { command: outs[0].command + ` (× ${n})`, output: '', ms: outs.reduce((a, o) => a + o.ms, 0) };
}

// 처음 상태로: 모든 서비스 v1, 복제본 1, 배포 기록은 남김
async function reset(env = {}) {
  const st = load();
  st.versions = {}; st.replicas = {}; st.deploys = []; st.env = env; // 실행마다 깨끗한 환경에서 시작
  save(st);
  const r = await compose(['up', '-d', '--force-recreate', '--scale', 'currencyservice=1', '--scale', 'checkoutservice=1', '--remove-orphans'], st);
  return r;
}

module.exports = { deploy, rollback, restart, scaleout, execute, plan, injectRunaway, reset, load, save, ENV_DIR };
