/**
 * 端到端验证：主模型是死模型时，failover 自动切换到池内真实可用模型。
 * 用法：node tests/e2e-failover.mjs
 */
import { runDag, normalizeDag } from '../lib/engine.js';
import { createGateway } from '../lib/gateway.js';
import { parseCredentialsYaml, pickGateway } from '../lib/credentials.js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const baseURL = process.env.DSH_DAG_BASE_URL || 'http://127.0.0.1:8790/v1';
let apiKey = process.env.DSH_DAG_API_KEY || '';
if (!apiKey) {
  try {
    const raw = await readFile(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8');
    const parsed = parseCredentialsYaml(raw);
    apiKey = parsed.DEEPSEEK_API_KEY || parsed.AWE_API_KEY || parsed.BENDI_API_KEY || '';
  } catch { /* 无凭据文件就裸跑（本地网关可能不校验） */ }
}
const gateway = createGateway(pickGateway([{ baseURL, apiKey }]));

const dag = normalizeDag({
  task: 'failover 端到端验证',
  nodes: [{
    id: 'FO',
    kind: 'text',
    model: 'trae-cn/nonexistent-dead-model-xxx',
    prompt: '只回复两个字：成功',
    retries: 0,
    failoverMax: 2,
  }],
});
const pool = ['trae-cn/deepseek-v4.1-flash', 'codebuddy-cn/glm-5.4'];

const events = [];
const result = await runDag({
  dag,
  gateway,
  runsRoot: process.env.DAG_RUNS_DIR || join(homedir(), '.dsh', 'dag-runs'),
  runId: 'e2e-fo-' + Date.now(),
  pool,
  onEvent: (ev) => events.push(ev),
});

const env = result.nodes.FO || {};
console.log('status =', result.status);
console.log('node status =', env.status, '| model =', env.model, '| errorCode =', env.errorCode);
console.log('error =', env.error);
console.log('failover =', JSON.stringify(env.failover, null, 2));
console.log('output =', JSON.stringify(env.output));
console.log('model-failover events =', JSON.stringify(events.filter((e) => e.type === 'model-failover')));
process.exit(env.status === 'ok' && env.failover && env.failover.switched ? 0 : 1);
