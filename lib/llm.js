// 공급자 선택: .env의 LLM_PROVIDER = gemini | claude
const { loadEnv } = require('./env.js');
function makeClient() {
  loadEnv();
  const p = (process.env.LLM_PROVIDER || 'gemini').toLowerCase();
  if (p === 'claude') { const Anthropic = require('@anthropic-ai/sdk').default; const c = new Anthropic(); c.provider = 'claude'; return c; }
  return require('./gemini.js').makeGeminiClient();
}
module.exports = { makeClient };
