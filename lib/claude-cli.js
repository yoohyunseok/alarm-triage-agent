// Claude Code 헤드리스 모드(claude -p) 공급자. PC에 로그인된 Claude Code 구독을 쓴다 (로컬 실험용, 배포 서버에선 쓰지 않음).
// Gemini와 같은 지시문(SYSTEM)·같은 조회 도구(lib/mcp-tools.js)·같은 제출 형식(Core.SUBMIT)을 쓰고, 기본 도구(파일·명령)는 끈다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const Core = require('../core.js');

function makeClaudeCliClient({ model = process.env.CLAUDE_CLI_MODEL || 'sonnet', bin = process.env.CLAUDE_CLI_BIN || 'claude' } = {}) {
  // 조사 한 건: claude가 도구 루프를 스스로 돌리고, 마지막 판정은 --json-schema로 받는다
  async function run({ ep, system, prompt, maxTurns, signal }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alarm-claude-'));
    const epFile = path.join(dir, 'episode.json'), callsFile = path.join(dir, 'calls.jsonl'), cfg = path.join(dir, 'mcp.json');
    fs.writeFileSync(epFile, JSON.stringify(ep));
    fs.writeFileSync(callsFile, '');
    fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { alarm: { command: process.execPath, args: [path.join(__dirname, 'mcp-tools.js'), epFile, callsFile] } } }));
    const args = ['-p', '--output-format', 'json', '--model', model, '--system-prompt', system,
      '--mcp-config', cfg, '--strict-mcp-config', '--tools', '', '--allowedTools', 'mcp__alarm',
      '--json-schema', JSON.stringify(Core.SUBMIT.input_schema), '--max-turns', String(maxTurns), '--no-session-persistence'];
    const out = await new Promise((resolve, reject) => {
      const p = spawn(bin, args, { cwd: dir, shell: false, windowsHide: true });
      let so = '', se = '';
      p.stdout.on('data', (d) => (so += d)); p.stderr.on('data', (d) => (se += d));
      const stop = () => p.kill();
      if (signal) signal.addEventListener('abort', stop, { once: true });
      p.on('error', (e) => reject(new Error('claude 실행 실패 (Claude Code 설치·로그인 확인): ' + e.message)));
      p.on('close', (code) => {
        if (signal) signal.removeEventListener('abort', stop);
        if (signal && signal.aborted) return reject(new Error('AI 조사 중단됨'));
        try { resolve(JSON.parse(so)); } catch { reject(new Error(`claude 종료 코드 ${code}: ${(se || so).slice(0, 300)}`)); }
      });
      p.stdin.end(prompt);
    });
    const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    fs.rmSync(dir, { recursive: true, force: true });
    if (out.is_error || !out.structured_output) {
      const msg = out.subtype === 'error_max_turns' ? '판정 제출 없이 최대 반복 도달' : `claude 오류(${out.subtype}): ${String(out.result || '').slice(0, 200)}`;
      throw new Error(msg);
    }
    return { judgment: out.structured_output, calls, turns: out.num_turns, model: Object.keys(out.modelUsage || {})[0] || model };
  }
  return { provider: 'claude-cli', run };
}
module.exports = { makeClaudeCliClient };
