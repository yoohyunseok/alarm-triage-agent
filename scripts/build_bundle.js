// data/cases + data/scenarios.json → data/bundle.js (정적 페이지에서 바로 읽기)
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..'), dir = path.join(root, 'data', 'cases');
const cases = fs.readdirSync(dir).filter((f) => f.startsWith('re2ob')).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f))));
const scenarios = JSON.parse(fs.readFileSync(path.join(root, 'data', 'scenarios.json')));
fs.writeFileSync(path.join(root, 'data', 'bundle.js'), '// 자동 생성: node scripts/build_bundle.js\nwindow.DATA = ' + JSON.stringify({ cases, scenarios }) + ';\n');
console.log('bundle', cases.length, scenarios.length, Math.round(fs.statSync(path.join(root, 'data', 'bundle.js')).size / 1024) + 'KB');
