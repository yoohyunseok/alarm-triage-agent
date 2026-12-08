// .env 파일을 읽어 process.env에 채운다 (이미 있는 값은 덮어쓰지 않음). 키는 코드·채팅에 두지 않는다.
const fs = require('fs');
const path = require('path');
function loadEnv(file = path.join(__dirname, '..', '.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
module.exports = { loadEnv };
