// Claude Code(claude -p)에 Gemini와 같은 조회 도구를 연결하는 아주 작은 MCP 서버 (stdio, 줄 단위 JSON-RPC)
//   node lib/mcp-tools.js <에피소드 JSON 파일> <도구 호출 기록 파일(jsonl)>
const fs = require('fs');
const Core = require('../core.js');

const [epFile, callsFile] = process.argv.slice(2);
const ep = JSON.parse(fs.readFileSync(epFile, 'utf8'));
const impl = Core.makeTools(ep, Core.groupAlerts(ep.alerts));
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

function handle(m) {
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'alarm', version: '1.0.0' } } });
  if (m.method === 'tools/list') return send({ id: m.id, result: { tools: Core.TOOL_DEFS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })) } });
  if (m.method === 'tools/call') {
    const { name, arguments: input = {} } = m.params;
    let output, isError = false;
    try { if (!impl[name]) throw new Error('알 수 없는 도구: ' + name); output = impl[name](input); }
    catch (e) { output = { error: e.message }; isError = true; }
    fs.appendFileSync(callsFile, JSON.stringify({ name, input, output }) + '\n');
    return send({ id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(output) }], isError } });
  }
  if (m.id !== undefined) send({ id: m.id, ...(m.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'not supported: ' + m.method } }) });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) handle(JSON.parse(line)); }
});
