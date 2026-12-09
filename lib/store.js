// 장애 기록과 결정 상태를 한 곳(JSON 파일)에 저장한다.
// Slack과 웹 어느 쪽에서 눌러도 이 파일 하나만 보고 결정하므로, 먼저 누른 쪽만 적용된다.
// Node는 한 번에 한 작업만 처리하고 여기 함수는 전부 동기(읽기 → 비교 → 쓰기 사이에 다른 요청이 끼지 못함)라
// '대기일 때만 받아들이기'가 그대로 비교 후 갱신이 된다.
const fs = require('fs');
const path = require('path');

const STATUS = { PENDING: '대기', APPROVED: '승인', ALT: '다른 조치', REJECTED: '거절' };

function makeStore(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { incidents: {} });
  const write = (db) => { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db, null, 1)); fs.renameSync(tmp, file); };

  function create(inc) {
    const db = read();
    if (db.incidents[inc.id]) throw new Error('이미 있는 장애 id: ' + inc.id);
    db.incidents[inc.id] = { step: 0, decision: { status: STATUS.PENDING }, decisions: [], actions: [], ...inc };
    write(db);
    return db.incidents[inc.id];
  }
  const get = (id) => read().incidents[id] || null;
  const list = () => Object.values(read().incidents).sort((a, b) => b.createdAt - a.createdAt);
  function update(id, fn) {
    const db = read();
    const inc = db.incidents[id];
    if (!inc) return null;
    fn(inc);
    write(db);
    return inc;
  }
  // 결정: 지금 단계(step)가 '대기'일 때만 받아들인다. 아니면 먼저 받은 결정을 돌려준다.
  // d = { status: '승인'|'다른 조치'|'거절', action, by, via: '웹'|'Slack', at }
  function decide(id, step, d) {
    const db = read();
    const inc = db.incidents[id];
    if (!inc) return { ok: false, reason: 'not_found' };
    if (inc.step !== step || inc.decision.status !== STATUS.PENDING) return { ok: false, reason: 'already', decision: inc.decision, incident: inc };
    inc.decision = { ...d, step };
    inc.decisions.push(inc.decision);
    write(db);
    return { ok: true, decision: inc.decision, incident: inc };
  }
  // 감사 로그(누가 언제 무엇을 했는지): 장애별 기록을 파일 끝에 한 줄씩 추가만 한다. 고치거나 지우는 함수는 없다.
  // e = { type, text, by?, ...자세한 값 }
  const auditFile = file.replace(/\.json$/, '') + '-audit.jsonl';
  function appendAudit(id, e, at = Date.now()) {
    const row = { incident: id, at, ...e };
    fs.appendFileSync(auditFile, JSON.stringify(row) + '\n');
    return row;
  }
  const auditOf = (id) => (fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.incident === id) : []);
  return { create, get, list, update, decide, appendAudit, auditOf, file, auditFile };
}

module.exports = { makeStore, STATUS };
