/**
 * dsh-dag-fanout / failover.test.mjs
 *
 * 模型自主降级（failover）单测：假网关注入 429 / 空产出 / ABORTED / NETWORK，
 * 验证切换、关闭、上限、预算计数与 redundant>1 原语义不回归。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeNode, failoverCandidates, normalizeNode, DagError, LIMITS, runDag } from '../lib/engine.js';

const MSGS = [{ role: 'user', content: 'hi' }];

/** 假网关：按模型名注入行为；'empty'=空串产出，'429'/'dead'/'aborted'=错误，其余字符串=正常产出。 */
function fakeGateway(behavior) {
  const calls = [];
  return {
    calls,
    complete: async ({ model }) => {
      calls.push(model);
      const b = behavior[model];
      if (b === undefined) throw Object.assign(new Error('HTTP 404 model not found: ' + model), { status: 404 });
      if (b === 'empty') return { text: '   ', usage: { total_tokens: 1 }, model, elapsed: 1 };
      if (b === '429') throw Object.assign(new Error('429 rate limited'), { status: 429 });
      if (b === 'dead') throw Object.assign(new Error('connection refused'), { code: 'NETWORK' });
      if (b === 'timeout') throw Object.assign(new Error('timeout after 180000ms'), { code: 'TIMEOUT' });
      if (b === 'aborted') throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
      return { text: b, usage: { total_tokens: 10 }, model, elapsed: 1 };
    },
  };
}

function mkNode(extra) {
  return normalizeNode({ id: 'T1', kind: 'text', model: 'trae-cn/primary', prompt: 'do it', ...(extra || {}) });
}

const baseBudget = () => ({ spent: 0, charge() { this.spent += 1; } });
const baseDeps = (gateway, pool, budget) => ({ gateway, pool: pool || [], budget: budget || baseBudget() });

test('LIMITS.failoverMax 默认 3', () => {
  assert.equal(LIMITS.failoverMax, 3);
});

test('normalizeNode 解析 failover / failoverMax（默认开、上限夹紧 1-8）', () => {
  const a = normalizeNode({ id: 'A', model: 'm', prompt: 'p' });
  assert.equal(a.failover, true);
  assert.equal(a.failoverMax, undefined);
  const b = normalizeNode({ id: 'A', model: 'm', prompt: 'p', failover: false, failoverMax: 99 });
  assert.equal(b.failover, false);
  assert.equal(b.failoverMax, 8);
  const c = normalizeNode({ id: 'A', model: 'm', prompt: 'p', failoverMax: 0 });
  assert.equal(c.failoverMax, 1);
});

test('failoverCandidates：同厂商优先、池序兜底、去重、排除主模型、上限', () => {
  const pool = ['trae-cn/glm-5.3', 'codebuddy-cn/glm-5.4', 'trae-cn/kimi', 'trae-cn/primary', 'trae-cn/extra'];
  assert.deepEqual(
    failoverCandidates('trae-cn/primary', pool, 3),
    ['trae-cn/glm-5.3', 'trae-cn/kimi', 'trae-cn/extra'],
  );
  // cap=4 时同厂商 3 个 + 池序首个异厂商
  assert.deepEqual(
    failoverCandidates('trae-cn/primary', pool, 4),
    ['trae-cn/glm-5.3', 'trae-cn/kimi', 'trae-cn/extra', 'codebuddy-cn/glm-5.4'],
  );
  assert.deepEqual(failoverCandidates('trae-cn/primary', pool), failoverCandidates('trae-cn/primary', pool, LIMITS.failoverMax));
  assert.deepEqual(failoverCandidates('trae-cn/primary', ['trae-cn/primary']), []);
});

test('主模型 429 重试耗尽 → 自动切换同厂商备选成功，envelope 带 failover 历史', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': '429', 'trae-cn/backup': 'backup-output' });
  const env = await executeNode(mkNode({ retries: 0 }), MSGS, baseDeps(gw, ['trae-cn/backup', 'other/m1']));
  assert.equal(env.status, 'ok');
  assert.equal(env.output, 'backup-output');
  assert.equal(env.model, 'trae-cn/backup');
  assert.equal(env.failover.switched, true);
  assert.equal(env.failover.from, 'trae-cn/primary');
  assert.equal(env.failover.used, 'trae-cn/backup');
  assert.equal(env.failover.tried.length, 1);
  assert.equal(env.failover.tried[0].model, 'trae-cn/primary');
  assert.match(env.failover.tried[0].error, /429/);
});

test('主模型空产出 → 视为未完成并切换备选', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': 'empty', 'trae-cn/backup': 'good' });
  const env = await executeNode(mkNode(), MSGS, baseDeps(gw, ['trae-cn/backup']));
  assert.equal(env.status, 'ok');
  assert.equal(env.model, 'trae-cn/backup');
  assert.match(env.failover.tried[0].error, /EMPTY_OUTPUT/);
});

test('ABORTED 不切换，直接失败', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': 'aborted', 'trae-cn/backup': 'good' });
  const env = await executeNode(mkNode(), MSGS, baseDeps(gw, ['trae-cn/backup']));
  assert.equal(env.status, 'failed');
  assert.equal(env.errorCode, 'ABORTED');
  assert.equal(gw.calls.filter((m) => m === 'trae-cn/backup').length, 0);
  assert.equal(env.failover, undefined);
});

test('BUDGET 超限不切换', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': '429', 'trae-cn/backup': 'good' });
  const budget = { spent: 0, charge() { this.spent += 1; if (this.spent > 1) throw new DagError('budget exceeded', { code: 'BUDGET' }); } };
  const env = await executeNode(mkNode({ retries: 0 }), MSGS, { gateway: gw, pool: ['trae-cn/backup'], budget });
  assert.equal(env.status, 'failed');
  assert.equal(env.errorCode, 'BUDGET');
  assert.equal(gw.calls.filter((m) => m === 'trae-cn/backup').length, 0);
});

test('failover:false 关闭降级，保持原始失败', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': '429', 'trae-cn/backup': 'good' });
  const env = await executeNode(mkNode({ failover: false, retries: 0 }), MSGS, baseDeps(gw, ['trae-cn/backup']));
  assert.equal(env.status, 'failed');
  assert.equal(env.errorCode, 'HTTP_429');
  assert.equal(gw.calls.filter((m) => m === 'trae-cn/backup').length, 0);
  assert.equal(env.failover, undefined);
});

test('全部候选未完成 → FAILOVER_EXHAUSTED，tried 按尝试顺序完整记录', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': 'dead', 'trae-cn/b1': 'dead', 'trae-cn/b2': 'empty', 'other/b3': '429' });
  const env = await executeNode(mkNode({ retries: 0, failoverMax: 3 }), MSGS, baseDeps(gw, ['trae-cn/b1', 'trae-cn/b2', 'other/b3']));
  assert.equal(env.status, 'failed');
  assert.equal(env.errorCode, 'FAILOVER_EXHAUSTED');
  assert.equal(env.failover.exhausted, true);
  assert.deepEqual(
    env.failover.tried.map((t) => t.model),
    ['trae-cn/primary', 'trae-cn/b1', 'trae-cn/b2', 'other/b3'],
  );
});

test('agent 节点不降级（宿主 runAgent 自决模型）', async () => {
  const gw = fakeGateway({});
  const env = await executeNode(mkNode({ kind: 'agent' }), MSGS, baseDeps(gw, ['trae-cn/backup']));
  assert.equal(env.status, 'failed');
  assert.equal(env.errorCode, 'NO_AGENT_RUNNER');
  assert.equal(gw.calls.length, 0);
});

test('budget 对每次尝试（含 failover 调用）计数', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': '429', 'trae-cn/backup': 'good' });
  const budget = baseBudget();
  const env = await executeNode(mkNode({ retries: 0 }), MSGS, { gateway: gw, pool: ['trae-cn/backup'], budget });
  assert.equal(env.status, 'ok');
  assert.equal(budget.spent, 2);
});

test('redundant>1 候选也必须满足 outputContract', async () => {
  let calls = 0;
  const gw = {
    complete: async ({ model }) => {
      calls += 1;
      return {
        text: calls === 1 ? '{"other":"ok"}' : '{"summary":"valid","risks":["risk"]}',
        usage: { total_tokens: 5 },
        model,
        elapsed: 1,
      };
    },
  };
  const env = await executeNode(
    mkNode({ redundant: 2, retries: 0, outputContract: { type: 'json', required: ['summary', 'risks'] } }),
    MSGS,
    baseDeps(gw, []),
  );
  assert.equal(env.status, 'ok');
  assert.equal(env.output, '{"summary":"valid","risks":["risk"]}');
  assert.equal(env.redundant.n, 2);
  assert.equal(env.redundant.ok, 1);
});

test('redundant>1 路径保持原语义（不触发 failover）', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': '429', 'trae-cn/backup': 'good' });
  const env = await executeNode(mkNode({ redundant: 2, retries: 0 }), MSGS, baseDeps(gw, ['trae-cn/backup']));
  assert.equal(env.status, 'failed');
  assert.equal(env.errorCode, 'REDUNDANT_ALL_FAILED');
});

test('主模型 TIMEOUT → 切换备选（TIMEOUT 可降级，只是不原地重试）', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': 'timeout', 'trae-cn/backup': 'good' });
  const env = await executeNode(mkNode({ retries: 2 }), MSGS, baseDeps(gw, ['trae-cn/backup']));
  assert.equal(env.status, 'ok');
  assert.equal(env.model, 'trae-cn/backup');
  assert.equal(env.failover && env.failover.switched, true);
  // TIMEOUT 不可原地重试：主模型只尝试一次
  assert.deepEqual(gw.calls, ['trae-cn/primary', 'trae-cn/backup']);
});

test('runDag 原始 dag（未 normalize）默认启用 failover —— t8ju 回归', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': 'timeout', 'trae-cn/backup': 'good' });
  const runsRoot = mkdtempSync(join(tmpdir(), 'dsh-fo-run-'));
  try {
    const dag = { task: 't', nodes: [{ id: 'T1', kind: 'text', model: 'trae-cn/primary', prompt: 'p', deps: [], retries: 0 }] };
    const result = await runDag({ dag, gateway: gw, runsRoot, runId: 'fo-test', pool: ['trae-cn/backup'] });
    assert.equal(result.ok, 1);
    const env = result.nodes.T1;
    assert.equal(env.status, 'ok');
    assert.equal(env.model, 'trae-cn/backup');
    assert.equal(env.failover && env.failover.switched, true);
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('redundant>1 拒绝空白候选并透传 TOKEN_BUDGET（不被其他成功候选吞掉）', async () => {
  const gwEmpty = { complete: async ({ model }) => ({ text: '   ', usage: { total_tokens: 1 }, model, elapsed: 1 }) };
  const envEmpty = await executeNode(mkNode({ redundant: 2, retries: 0 }), MSGS, baseDeps(gwEmpty, []));
  assert.equal(envEmpty.status, 'failed');
  assert.equal(envEmpty.errorCode, 'REDUNDANT_ALL_FAILED');

  let calls = 0;
  const gwFatal = {
    complete: async ({ model }) => {
      calls += 1;
      if (calls === 2) throw new DagError('token budget exceeded', { code: 'TOKEN_BUDGET' });
      return { text: 'ok', usage: { total_tokens: 5 }, model, elapsed: 1 };
    },
  };
  const envFatal = await executeNode(mkNode({ redundant: 2, retries: 0 }), MSGS, baseDeps(gwFatal, []));
  assert.equal(envFatal.status, 'failed');
  assert.equal(envFatal.errorCode, 'TOKEN_BUDGET');
});

test('failoverCandidates 支持 exclude 排除同场在用模型', () => {
  const pool = ['trae-cn/primary', 'trae-cn/peer', 'trae-cn/free', 'other/m1'];
  assert.deepEqual(
    failoverCandidates('trae-cn/primary', pool, 3, ['trae-cn/peer']),
    ['trae-cn/free', 'other/m1'],
  );
});
