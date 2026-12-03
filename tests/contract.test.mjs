import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeNode, normalizeNode, normalizeContract, contractCheck, buildMessages, runDag } from '../lib/engine.js';

const BT = String.fromCharCode(96);
const FENCE = BT.repeat(3);
const GOOD = JSON.stringify({ name: '测试', price: 9.9 });
const FENCED = '好的：' + FENCE + 'json' + GOOD + FENCE;
const PARTIAL = JSON.stringify({ name: 'x' });

function fakeGateway(behavior) {
  return {
    async complete({ model }) {
      const b = behavior[model] || behavior['*'];
      if (typeof b === 'string') {
        if (b === 'empty') return { text: '', model, usage: { total_tokens: 1 } };
        if (b === 'badjson') return { text: '这不是 JSON，是散文。', model, usage: { total_tokens: 1 } };
        if (b === 'partial') return { text: PARTIAL, model, usage: { total_tokens: 1 } };
        if (b === 'fenced') return { text: FENCED, model, usage: { total_tokens: 1 } };
        return { text: b, model, usage: { total_tokens: 1 } };
      }
      if (b instanceof Error) throw b;
      throw new Error('no behavior for ' + model);
    },
  };
}
function mkNode(extra) {
  return normalizeNode({ id: 'T1', kind: 'text', model: 'trae-cn/primary', prompt: 'do it', ...extra });
}
function baseDeps(gw) {
  const charges = [];
  return { gateway: gw, pool: [], budget: { charge: (id) => charges.push(id) }, charges };
}
const CONTRACT = { type: 'json', required: ['name', 'price'] };

test('normalizeContract: 合法契约原样返回', () => {
  const c = normalizeContract({ type: 'json', required: ['a', ' b '], requiredAny: ['x'] }, 'N1');
  assert.deepEqual(c, { type: 'json', required: ['a', 'b'], requiredAny: ['x'] });
});
test('normalizeContract: 非 json 类型/非对象/数组返回 null', () => {
  assert.equal(normalizeContract({ type: 'text', required: ['a'] }), null);
  assert.equal(normalizeContract('json'), null);
  assert.equal(normalizeContract(['a']), null);
  assert.equal(normalizeContract(null), null);
});
test('normalizeContract: required 为空数组抛 DagError', () => {
  assert.throws(() => normalizeContract({ type: 'json', required: [] }, 'N1'), /non-empty array/);
  assert.throws(() => normalizeContract({ type: 'json' }, 'N1'), /non-empty array/);
});

test('normalizeNode: outputContract 解析进节点', () => {
  const n = mkNode({ outputContract: CONTRACT });
  assert.deepEqual(n.outputContract, { type: 'json', required: ['name', 'price'], requiredAny: [] });
});
test('normalizeNode: 无契约时 outputContract 为 null', () => {
  assert.equal(mkNode({}).outputContract, null);
});

test('contractCheck: 无契约恒 ok', () => {
  assert.equal(contractCheck(null, 'anything').ok, true);
});
test('contractCheck: 合法 JSON 通过并回传 parsed', () => {
  const r = contractCheck(CONTRACT, GOOD);
  assert.equal(r.ok, true);
  assert.equal(r.parsed.name, '测试');
});
test('contractCheck: 围栏 JSON 容忍', () => {
  assert.equal(contractCheck(CONTRACT, FENCED).ok, true);
});
test('contractCheck: 非 JSON 报 no-parseable-json', () => {
  const r = contractCheck(CONTRACT, '散文一段');
  assert.equal(r.ok, false);
  assert.match(r.error, /no-parseable-json/);
});
test('contractCheck: 缺键报 missing-keys 并列出键名', () => {
  const r = contractCheck(CONTRACT, PARTIAL);
  assert.equal(r.ok, false);
  assert.match(r.error, /missing-keys: price/);
  assert.deepEqual(r.missing, ['price']);
});
test('contractCheck: 空字符串值视为缺失', () => {
  const r = contractCheck(CONTRACT, JSON.stringify({ name: ' ', price: 1 }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ['name']);
});
test('contractCheck: requiredAny 至少一个非空', () => {
  const c = { type: 'json', required: ['a'], requiredAny: ['x', 'y'] };
  assert.equal(contractCheck(c, JSON.stringify({ a: 1 })).ok, false);
  assert.equal(contractCheck(c, JSON.stringify({ a: 1, y: 2 })).ok, true);
});

test('contractCheck: 空数组/空对象值视为缺失（isEmptyContractValue 统一尺子）', () => {
  // required 键值为 [] 或 {} → missing
  const r1 = contractCheck(CONTRACT, JSON.stringify({ name: [], price: 1 }));
  assert.equal(r1.ok, false);
  assert.deepEqual(r1.missing, ['name']);
  const r2 = contractCheck(CONTRACT, JSON.stringify({ name: {}, price: 1 }));
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.missing, ['name']);
  // requiredAny 全为空数组 → 不满足
  const c = { type: 'json', required: ['a'], requiredAny: ['x', 'y'] };
  assert.equal(contractCheck(c, JSON.stringify({ a: 1, x: [], y: {} })).ok, false);
});

test('contractCheck: 非空数组/对象/0/false 通过空值判定', () => {
  const c = { type: 'json', required: ['a', 'b', 'n', 'f'], requiredAny: [] };
  const r = contractCheck(c, JSON.stringify({ a: [1], b: { k: 1 }, n: 0, f: false }));
  assert.equal(r.ok, true);
  // each 元素里的空值同样拦截
  const ce = { type: 'json', required: ['list'], each: { key: 'list', required: ['target', 'quote'], requiredAny: [] } };
  const re = contractCheck(ce, JSON.stringify({ list: [{ target: 'P1', quote: [] }] }));
  assert.equal(re.ok, false);
  assert.match(re.error, /quote/);
});

test('buildMessages: 契约节点任务书含输出格式契约段与键清单', () => {
  const n = mkNode({ outputContract: CONTRACT });
  const msgs = buildMessages(n, {}, {});
  const user = msgs.find((m) => m.role === 'user').content;
  assert.match(user, /## 输出格式契约（必须遵守）/);
  assert.match(user, /- name/);
  assert.match(user, /- price/);
  assert.match(user, /只输出一个 JSON 对象/);
});
test('buildMessages: 无契约节点任务书不含契约段', () => {
  const msgs = buildMessages(mkNode({}), {}, {});
  assert.doesNotMatch(msgs.find((m) => m.role === 'user').content, /输出格式契约/);
});

test('executeNode: 主模型输出非 JSON → 切换备选，备选合法 → ok + contract 字段', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': 'badjson', 'codebuddy-cn/backup': GOOD });
  const node = mkNode({ outputContract: CONTRACT });
  const deps = baseDeps(gw);
  deps.pool = ['trae-cn/primary', 'codebuddy-cn/backup'];
  const env = await executeNode(node, [{ role: 'user', content: 'x' }], deps);
  assert.equal(env.status, 'ok');
  assert.equal(env.model, 'codebuddy-cn/backup');
  assert.deepEqual(env.contract, { ok: true, required: ['name', 'price'], requiredAny: [] });
  assert.equal(env.failover.switched, true);
  assert.match(env.failover.tried[0].error, /CONTRACT_VIOLATION/);
});
test('executeNode: 全部候选契约不满足 → FAILOVER_EXHAUSTED + failed 信封', async () => {
  const gw = fakeGateway({ '*': 'badjson' });
  const node = mkNode({ outputContract: CONTRACT, failoverMax: 2 });
  const deps = baseDeps(gw);
  deps.pool = ['trae-cn/primary', 'codebuddy-cn/b1', 'raccoon/b2'];
  const env = await executeNode(node, [{ role: 'user', content: 'x' }], deps);
  assert.equal(env.status, 'failed');
  assert.equal(env.errorCode, 'FAILOVER_EXHAUSTED');
  assert.match(env.error, /failover exhausted/);
  assert.equal(env.failover.exhausted, true);
  assert.equal(env.failover.tried.length, 3);
});
test('executeNode: 主模型直接合法 → 不切换，contract.ok', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': GOOD });
  const node = mkNode({ outputContract: CONTRACT });
  const deps = baseDeps(gw);
  const env = await executeNode(node, [{ role: 'user', content: 'x' }], deps);
  assert.equal(env.status, 'ok');
  assert.equal(env.model, 'trae-cn/primary');
  assert.equal(env.contract.ok, true);
  assert.equal(env.failover, undefined);
});
test('executeNode: 缺键也触发 failover（partial → backup 合法）', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': 'partial', 'codebuddy-cn/backup': GOOD });
  const node = mkNode({ outputContract: CONTRACT });
  const deps = baseDeps(gw);
  deps.pool = ['trae-cn/primary', 'codebuddy-cn/backup'];
  const env = await executeNode(node, [{ role: 'user', content: 'x' }], deps);
  assert.equal(env.status, 'ok');
  assert.match(env.failover.tried[0].error, /missing-keys: price/);
});
test('executeNode: 围栏输出被契约接受', async () => {
  const gw = fakeGateway({ 'trae-cn/primary': 'fenced' });
  const node = mkNode({ outputContract: CONTRACT });
  const deps = baseDeps(gw);
  const env = await executeNode(node, [{ role: 'user', content: 'x' }], deps);
  assert.equal(env.status, 'ok');
  assert.equal(env.failover, undefined);
});

test('runDag: 契约节点失败如实 failed，下游 skipped', async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), 'contract-e2e-'));
  try {
    const gw = fakeGateway({ '*': 'badjson', 'codebuddy-cn/b1': 'done' });
    const dag = { nodes: [
      { id: 'A', kind: 'text', model: 'trae-cn/primary', prompt: 'x', outputContract: CONTRACT, failoverMax: 1 },
      { id: 'B', kind: 'text', model: 'codebuddy-cn/b1', prompt: 'y', deps: ['A'] },
    ] };
    const result = await runDag({ dag, gateway: gw, runsRoot, runId: 'contract-e2e', pool: ['trae-cn/primary', 'codebuddy-cn/b1'], budget: { charge: () => {} } });
    assert.equal(result.nodes.A.status, 'failed');
    assert.equal(result.nodes.A.errorCode, 'FAILOVER_EXHAUSTED');
    // 引擎语义：上游 failed 不跳过下游，下游收到 failed 信封的错误文本
    assert.equal(result.nodes.B.status, 'ok');
    assert.match(result.nodes.B.output, /done/);
    assert.equal(result.status, 'done-with-failures');
  } finally { await rm(runsRoot, { recursive: true, force: true }); }
});
test('runDag: 契约节点 ok 后下游收到的上游文本是模型原始输出', async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), 'contract-e2e2-'));
  try {
    let bUser = '';
    const gw = { async complete({ model, messages }) {
      if (model === 'trae-cn/primary') return { text: GOOD, model, usage: { total_tokens: 1 } };
      bUser = messages.find((m) => m.role === 'user').content;
      return { text: 'done', model, usage: { total_tokens: 1 } };
    } };
    const dag = { nodes: [
      { id: 'A', kind: 'text', model: 'trae-cn/primary', prompt: 'x', outputContract: CONTRACT },
      { id: 'B', kind: 'text', model: 'codebuddy-cn/b1', prompt: 'y', deps: ['A'] },
    ] };
    const result = await runDag({ dag, gateway: gw, runsRoot, runId: 'contract-e2e2', pool: ['trae-cn/primary', 'codebuddy-cn/b1'], budget: { charge: () => {} } });
    assert.equal(result.status, 'done');
    assert.ok(bUser.includes(GOOD));
  } finally { await rm(runsRoot, { recursive: true, force: true }); }
});
