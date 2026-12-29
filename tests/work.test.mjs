/**
 * work.js / workrun.js 单测：dag_work 三段式流水线的纯函数层与编排层。
 *
 * 覆盖用户要求的三个重点：契约校验失败（含升级旗舰兜底）、预算熔断、
 * 并行写权限冲突隔离；另外覆盖模型分层、token 计量、上下文瘦身与报告渲染。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyTier,
  familyOf,
  pickWorkModels,
  workerModelFor,
  usageTotal,
  createBudget,
  normalizeChecks,
  normalizeWorkPlan,
  detectScopeConflicts,
  parsePlanJson,
  buildStage2Prompt,
  buildStage3Messages,
  renderWorkReport,
  DEFAULT_MAX_TOTAL_TOKENS,
  WARN_RATIO,
} from '../lib/work.js';
import { runWork, contractArg } from '../lib/workrun.js';

/* ------------------------------ 模型分层与成本分流 ------------------------------ */

test('classifyTier: flash/lite/mini 归轻量，pro 归旗舰', () => {
  assert.equal(classifyTier('trae-cn/deepseek-v4.1-flash'), 'light');
  assert.equal(classifyTier('codebuddy-cn/glm-5.3-lite'), 'light');
  assert.equal(classifyTier('awe/minimax-m3.1-mini'), 'light');
  assert.equal(classifyTier('trae-cn/DeepSeek-V4-Pro'), 'flagship');
  assert.equal(classifyTier(''), 'light');
});

test('pickWorkModels: 旗舰不进轻量梯队，轻量梯队家族分散', () => {
  const pool = [
    'trae-cn/DeepSeek-V4-Pro',
    'trae-cn/deepseek-v4.1-flash',
    'codebuddy-cn/glm-5.3-flash',
    'codebuddy-cn/kimi-k3.1-flash',
  ];
  const { flagship, lights } = pickWorkModels(pool, { lights: 2 });
  assert.equal(flagship, 'trae-cn/DeepSeek-V4-Pro');
  assert.equal(lights.length, 2);
  assert.ok(lights.every((m) => classifyTier(m) === 'light'), JSON.stringify(lights));
  assert.ok(!lights.includes(flagship));
  const fams = lights.map(familyOf);
  assert.equal(new Set(fams).size, fams.length, '轻量梯队应来自不同家族: ' + JSON.stringify(lights));
});

test('pickWorkModels: 池为空抛错；指定 flagship 生效', () => {
  assert.throws(() => pickWorkModels([], {}), /模型池为空/);
  const pool = ['trae-cn/DeepSeek-V4-Pro', 'codebuddy-cn/glm-5.3', 'trae-cn/deepseek-v4.1-flash'];
  const got = pickWorkModels(pool, { flagship: 'codebuddy-cn/glm-5.3' });
  assert.equal(got.flagship, 'codebuddy-cn/glm-5.3');
});

test('workerModelFor: 轻量梯队轮转，空梯队退旗舰', () => {
  assert.equal(workerModelFor(['a', 'b'], 0, 'F'), 'a');
  assert.equal(workerModelFor(['a', 'b'], 3, 'F'), 'b');
  assert.equal(workerModelFor([], 5, 'F'), 'F');
});

/* ------------------------------ token 计量与硬熔断 ------------------------------ */

test('usageTotal: 兼容 OpenAI 与 DSH TokenUsage 两种形状', () => {
  assert.equal(usageTotal({ total_tokens: 42 }), 42);
  assert.equal(usageTotal({ prompt_tokens: 10, completion_tokens: 5 }), 15);
  assert.equal(usageTotal({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 }), 12);
  assert.equal(usageTotal(null), 0);
  assert.equal(usageTotal({}), 0);
});

test('createBudget: 默认 120000，85% 预警、100% 熔断', () => {
  const b = createBudget({});
  assert.equal(b.limit, DEFAULT_MAX_TOTAL_TOKENS);
  assert.equal(WARN_RATIO, 0.85);
  const warn = b.add(Math.round(DEFAULT_MAX_TOTAL_TOKENS * 0.86));
  assert.equal(warn.warn, true);
  assert.equal(warn.exceeded, false);
  const over = b.add(Math.round(DEFAULT_MAX_TOTAL_TOKENS * 0.2));
  assert.equal(over.exceeded, true);
  assert.ok(over.ratio >= 1);
});

/* ------------------------------ 契约归一化 ------------------------------ */

test('normalizeChecks: 未知检查类型抛错', () => {
  assert.throws(() => normalizeChecks([{ kind: 'mystery', path: 'a.js' }], ['a.js']), /未知契约检查类型/);
});

test('normalizeChecks: 检查路径越出写权限范围抛错', () => {
  assert.throws(
    () => normalizeChecks([{ kind: 'file_exists', path: 'src/b.js' }], ['src/a.js']),
    /不在该子任务的写权限范围内/,
  );
});

test('normalizeChecks: 未给 checks 时按写入文件自动补 exists + nonempty', () => {
  const got = normalizeChecks(undefined, ['src/a.js', 'src/b.js']);
  assert.deepEqual(got.map((c) => c.kind), ['file_exists', 'file_exists', 'file_nonempty', 'file_nonempty']);
});

test('normalizeChecks: cmd_exitcode 必须给非空 command 数组', () => {
  assert.throws(() => normalizeChecks([{ kind: 'cmd_exitcode' }], []), /command 数组/);
  const ok = normalizeChecks([{ kind: 'cmd_exitcode', command: ['node', '-v'], expect_exit: 0 }], []);
  assert.equal(ok[0].kind, 'cmd_exitcode');
  assert.deepEqual(ok[0].command, ['node', '-v']);
});

test('normalizeChecks: 容忍真实模型的字符串命令 + exit_code 别名（实测 DeepSeek-V4-Pro 输出）', () => {
  // 真实 Stage1 原始输出：command 是字符串，退出码字段叫 exit_code
  const raw = [{ kind: 'cmd_exitcode', command: 'node --test test/slugify.test.js', exit_code: 0 }];
  const got = normalizeChecks(raw, ['test/slugify.test.js']);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].command, ['node', '--test', 'test/slugify.test.js']);
  assert.equal(got[0].expect_exit, 0);

  // camelCase 写法也认
  const camel = normalizeChecks([{ kind: 'cmd_exitcode', command: 'node -v', exitCode: 3 }], []);
  assert.equal(camel[0].expect_exit, 3);

  // 带引号的参数要保住空格
  const quoted = normalizeChecks([{ kind: 'cmd_exitcode', command: 'node --test "test/a b.test.js"' }], []);
  assert.deepEqual(quoted[0].command, ['node', '--test', 'test/a b.test.js']);
  assert.equal(quoted[0].expect_exit, undefined);
});

test('normalizeChecks: 字符串命令含 shell 元字符或引号未闭合 → 明确拒绝（执行侧不过 shell）', () => {
  assert.throws(
    () => normalizeChecks([{ kind: 'cmd_exitcode', command: 'node a.js | tee out.txt' }], []),
    /shell 元字符/,
  );
  assert.throws(
    () => normalizeChecks([{ kind: 'cmd_exitcode', command: 'node a.js > out.txt' }], []),
    /shell 元字符/,
  );
  assert.throws(
    () => normalizeChecks([{ kind: 'cmd_exitcode', command: 'node "a.js' }], []),
    /引号未闭合/,
  );
  // 空白字符串等于没给命令
  assert.throws(() => normalizeChecks([{ kind: 'cmd_exitcode', command: '   ' }], []), /command 数组/);
});

test('normalizeChecks: path 字段兼容 target / file 别名', () => {
  const got = normalizeChecks(
    [
      { kind: 'file_exists', target: 'src/a.js' },
      { kind: 'file_nonempty', file: 'src/a.js' },
    ],
    ['src/a.js'],
  );
  assert.deepEqual(got.map((c) => c.path), ['src/a.js', 'src/a.js']);
});

/* --------------------------- 并行写权限冲突隔离（Stage1） --------------------------- */

const plan = (subs, extra) => Object.assign({ globalContract: '模块 A 导出 foo(x) -> string', subtasks: subs }, extra || {});

test('normalizeWorkPlan: 两个子任务声明写同一文件 → 直接拒绝（并行冲突隔离）', () => {
  const raw = plan([
    { title: 'A', goal: '写 a', files: ['src/a.js'] },
    { title: 'B', goal: '写 b', files: ['src/a.js'] },
  ]);
  assert.throws(() => normalizeWorkPlan(raw, { root: '/repo' }), /文件写权限冲突：src\/a\.js/);
});

test('normalizeWorkPlan: 缺 globalContract / 超上限 / 空 files 都拒绝', () => {
  assert.throws(() => normalizeWorkPlan({ subtasks: [{ title: 'A', goal: 'g', files: ['a.js'] }] }, {}), /globalContract/);
  assert.throws(
    () => normalizeWorkPlan(plan([
      { title: 'A', goal: 'g', files: ['a.js'] },
      { title: 'B', goal: 'g', files: ['b.js'] },
    ]), { maxSubtasks: 1 }),
    /超过上限/,
  );
  assert.throws(() => normalizeWorkPlan(plan([{ title: 'A', goal: 'g', files: [] }]), {}), /缺少 files/);
});

test('normalizeWorkPlan: 正常规划产出带 checks 的契约与写权限范围', () => {
  const raw = plan([
    { title: 'A', goal: '写 a', files: ['src/a.js'], exports: ['foo'], acceptance: ['可被 import'], checks: [{ kind: 'regex_content', path: 'src/a.js', pattern: 'export function foo' }] },
    { title: 'B', goal: '写 b', files: ['src/b.js'] },
  ]);
  const got = normalizeWorkPlan(raw, { root: '/repo', maxSubtasks: 6 });
  assert.equal(got.subtasks.length, 2);
  assert.equal(got.subtasks[0].id, 'T1');
  assert.equal(got.subtasks[0].contract.root, '/repo');
  assert.equal(got.subtasks[0].contract.checks.length, 1);
  assert.deepEqual(got.subtasks[0].writeScope, ['src/a.js']);
  assert.equal(got.subtasks[1].contract.checks.length, 2, '无 checks 时自动补 exists+nonempty');
});

test('detectScopeConflicts: 找出被多个子任务声明的文件，互斥时为空', () => {
  const clean = detectScopeConflicts([{ id: 'T1', writeScope: ['a.js'] }, { id: 'T2', writeScope: ['b.js'] }]);
  assert.equal(clean.length, 0);
  const bad = detectScopeConflicts([{ id: 'T1', writeScope: ['a.js'] }, { id: 'T2', writeScope: ['a.js'] }]);
  assert.equal(bad.length, 1);
  assert.deepEqual(bad[0].owners, ['T1', 'T2']);
});

test('parsePlanJson: 容忍代码围栏与前后废话', () => {
  const fenced = '好的，规划如下：' + String.fromCharCode(10) + '```json' + String.fromCharCode(10) + '{"globalContract":"g","subtasks":[]}' + String.fromCharCode(10) + '```';
  const got = parsePlanJson(fenced);
  assert.equal(got.globalContract, 'g');
  assert.equal(parsePlanJson('完全不是 JSON'), null);
});

/* ------------------------------ 上下文瘦身 ------------------------------ */

test('buildStage2Prompt: 只含全局契约 + 当前子任务，不含其它子任务内容', () => {
  const prompt = buildStage2Prompt({
    globalContract: '接口：foo(x) -> string',
    subtask: { id: 'T2', title: '写 b', goal: '实现 bar', files: ['src/b.js'], exports: ['bar'], acceptance: ['可被 import'] },
  });
  assert.ok(prompt.includes('接口：foo(x) -> string'));
  assert.ok(prompt.includes('T2'));
  assert.ok(prompt.includes('src/b.js'));
  assert.ok(!prompt.includes('实现 baz'), '不得夹带其它子任务的内容');
  assert.ok(!prompt.includes('上一轮'), '不得夹带历史对话');
});

test('buildStage3Messages: 汇总每个子任务的 verdict 与升级标记', () => {
  const msgs = buildStage3Messages({
    task: '做个东西',
    globalContract: 'g',
    subtasks: [{ id: 'T1', title: 'A', files: ['a.js'] }, { id: 'T2', title: 'B', files: ['b.js'] }],
    results: { T1: { model: 'light-1', verdict: 'passed' }, T2: { model: 'F', verdict: 'failed', upgraded: true, unmet: 1 } },
  });
  const user = msgs[1].content;
  assert.ok(user.includes('T1'));
  assert.ok(user.includes('已升级旗舰兜底'));
  assert.ok(user.includes('unmet=1'));
});

test('renderWorkReport: 表格/冲突/回归/总装/失败原因都落进报告', () => {
  const md = renderWorkReport({
    task: '做个小工具',
    runId: 'work-1',
    flagship: 'trae-cn/DeepSeek-V4-Pro',
    lights: ['trae-cn/deepseek-v4.1-flash'],
    budget: { used: 90, limit: 100, ratio: 0.9, warn: true, exceeded: false },
    subtasks: [{ id: 'T1', title: 'A', files: ['a.js'], contract: { checks: [{ kind: 'file_exists', path: 'a.js' }] } }],
    results: { T1: { model: 'light-1', status: 'passed', verdict: 'passed', tokens: 12 } },
    conflicts: [{ file: 'x.js', owners: ['T1', 'T2'] }],
    regressions: [{ id: 'T1', detail: 'regex_content a.js 未匹配' }],
    stage3: '## 集成结论' + String.fromCharCode(10) + '可用',
    error: '',
  });
  assert.ok(md.includes('# 并行分工流水线 · 执行报告'));
  assert.ok(md.includes('已预警'));
  assert.ok(md.includes('| T1 |'));
  assert.ok(md.includes('冲突：x.js（T1 / T2）'));
  assert.ok(md.includes('契约复核回归'));
  assert.ok(md.includes('可用'));
});

/* ------------------------------ runWork 编排 ------------------------------ */

function fakeGateway(stage1Plan, opts) {
  const o = opts || {};
  const calls = [];
  return {
    calls,
    async complete(req) {
      const sys = req.messages[0].content;
      if (sys.includes('总控')) {
        calls.push('stage1');
        const text = typeof stage1Plan === 'function' ? stage1Plan(calls.length) : JSON.stringify(stage1Plan);
        return { text, usage: { total_tokens: o.stage1Tokens === undefined ? 10 : o.stage1Tokens } };
      }
      calls.push('stage3');
      if (o.stage3Throws) throw new Error('stage3 网关炸了');
      if (o.stage3Empty) return { text: '', usage: { total_tokens: 5 } };
      return { text: '## 集成结论' + String.fromCharCode(10) + '通过', usage: { total_tokens: 5 } };
    },
  };
}

const TWO_SUB_PLAN = plan([
  { title: 'A', goal: '写 a', files: ['a.js'] },
  { title: 'B', goal: '写 b', files: ['b.js'] },
]);

test('runWork: 两个子任务并行达标 → done，全部 passed，无升级', async () => {
  const gw = fakeGateway(TWO_SUB_PLAN);
  const spawned = [];
  let activeChecks = 0;
  let maxActiveChecks = 0;
  const out = await runWork({
    task: '做个东西',
    root: '/repo',
    gateway: gw,
    budget: createBudget({ maxTotalTokens: 100000 }),
    flagship: 'trae-cn/DeepSeek-V4-Pro',
    lights: ['trae-cn/deepseek-v4.1-flash'],
    spawnWorker: async (spec) => { spawned.push(spec); return { ok: true, worker_id: 'w-' + spec.label, child_id: 'c-' + spec.label }; },
    waitWorker: async () => ({ settled: true, worker: { verdict: 'passed', status: 'passed', contract: { unmet: 0 } } }),
    usageOf: async () => 30,
    runChecks: async () => {
      activeChecks += 1;
      maxActiveChecks = Math.max(maxActiveChecks, activeChecks);
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeChecks -= 1;
      return { passed: true, unmet: 0, results: [] };
    },
  });
  assert.equal(out.status, 'done');
  assert.equal(out.subtasks.length, 2);
  assert.ok(Object.values(out.results).every((r) => r.status === 'passed'));
  assert.ok(Object.values(out.results).every((r) => r.upgraded === false));
  assert.ok(spawned.every((s) => s.model === 'trae-cn/deepseek-v4.1-flash'), '默认派轻量模型');
  assert.ok(spawned.every((s) => s.contract.includes('file_exists')), '子任务契约随 spawn 下发');
  assert.equal(out.conflicts.length, 0);
  assert.equal(maxActiveChecks, 2, 'Stage3 子任务复核应并行执行');
  assert.equal(out.budget.used, 10 + 30 * 2 + 5);
});

test('runWork: 轻量模型契约连续 2 次不达标 → 同模型重试 1 次后再升级旗舰兜底', async () => {
  const gw = fakeGateway(plan([{ title: 'A', goal: '写 a', files: ['a.js'] }]));
  const models = [];
  let n = 0;
  const out = await runWork({
    task: '做个东西',
    root: '/repo',
    gateway: gw,
    budget: createBudget({ maxTotalTokens: 100000 }),
    flagship: 'trae-cn/DeepSeek-V4-Pro',
    lights: ['trae-cn/deepseek-v4.1-flash'],
    spawnWorker: async (spec) => { models.push(spec.model); n += 1; return { ok: true, worker_id: 'w' + n, child_id: 'c' + n }; },
    waitWorker: async () => ({
      settled: true,
      worker: n <= 2
        ? { verdict: 'failed', status: 'failed', contract: { unmet: 2 }, diagnostic: '契约未达标' }
        : { verdict: 'passed', status: 'passed', contract: { unmet: 0 } },
    }),
    usageOf: async () => 20,
  });
  assert.deepEqual(models, ['trae-cn/deepseek-v4.1-flash', 'trae-cn/deepseek-v4.1-flash', 'trae-cn/DeepSeek-V4-Pro']);
  const r = out.results.T1;
  assert.equal(r.status, 'passed');
  assert.equal(r.upgraded, true);
  assert.equal(r.model, 'trae-cn/DeepSeek-V4-Pro');
  assert.equal(r.attempts.length, 3);
  assert.equal(out.status, 'done');
});

test('runWork: 轻量模型首次契约失败、同模型重试达标 → 不升级旗舰', async () => {
  const gw = fakeGateway(plan([{ title: 'A', goal: '写 a', files: ['a.js'] }]));
  const models = [];
  let n = 0;
  const out = await runWork({
    task: '做个东西',
    root: '/repo',
    gateway: gw,
    budget: createBudget({ maxTotalTokens: 100000 }),
    flagship: 'trae-cn/DeepSeek-V4-Pro',
    lights: ['trae-cn/deepseek-v4.1-flash'],
    spawnWorker: async (spec) => { models.push(spec.model); n += 1; return { ok: true, worker_id: 'w' + n, child_id: 'c' + n }; },
    waitWorker: async () => ({
      settled: true,
      worker: n === 1
        ? { verdict: 'failed', status: 'failed', contract: { unmet: 1 }, diagnostic: '缺字段' }
        : { verdict: 'passed', status: 'passed', contract: { unmet: 0 } },
    }),
    usageOf: async () => 15,
  });
  assert.deepEqual(models, ['trae-cn/deepseek-v4.1-flash', 'trae-cn/deepseek-v4.1-flash']);
  assert.equal(out.results.T1.upgraded, false);
  assert.equal(out.status, 'done');
});

test('runWork: 真实目录捕获越权写入、完工后覆盖，并将 regressions 与产物摘录喂给 Stage3', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'dsh-work-snap-'));
  try {
    let stage3Prompt = '';
    const gw = {
      async complete(req) {
        if (req.messages[0].content.includes('总控')) {
          return { text: JSON.stringify(TWO_SUB_PLAN), usage: { total_tokens: 10 } };
        }
        stage3Prompt = req.messages[1].content;
        return { text: '## 集成结论\n有回归', usage: { total_tokens: 5 } };
      },
    };
    const out = await runWork({
      task: '并行写文件',
      root,
      concurrency: 1, // 串行让 T2 确定在 T1 完工后执行
      gateway: gw,
      budget: createBudget({ maxTotalTokens: 100000 }),
      flagship: 'F',
      lights: ['L'],
      spawnWorker: async (spec) => ({ ok: true, worker_id: spec.label, child_id: spec.label }),
      waitWorker: async (wid) => {
        if (wid === 'work-T1') {
          writeFileSync(join(root, 'a.js'), 'export const a = 1; // ORIGINAL-A', 'utf8');
        } else if (wid === 'work-T2') {
          writeFileSync(join(root, 'b.js'), 'export const b = 2; // FILE-B-SNIPPET', 'utf8');
          writeFileSync(join(root, 'a.js'), 'export const a = 999; // CLOBBERED', 'utf8');
          writeFileSync(join(root, 'extra.js'), 'sneaky', 'utf8');
        }
        return { settled: true, worker: { verdict: 'passed', status: 'passed', contract: { unmet: 0 } } };
      },
      usageOf: async () => 10,
      runChecks: async (contract) => {
        const isA = contract.checks.some((c) => c.path === 'a.js');
        return isA
          ? { passed: false, unmet: 1, results: [{ passed: false, kind: 'regex_content', target: 'a.js', detail: '内容被改写' }] }
          : { passed: true, unmet: 0, results: [] };
      },
    });
    assert.equal(out.status, 'done-with-failures');
    assert.ok(out.conflicts.some((c) => c.file === 'a.js'), '应检出 T1 完工后 a.js 被覆盖');
    assert.ok(out.conflicts.some((c) => c.file === 'extra.js'), '应检出未声明的越权写入 extra.js');
    assert.ok(stage3Prompt.includes('内容被改写'), 'Stage3 提示词应含 regressions');
    assert.ok(stage3Prompt.includes('extra.js'), 'Stage3 提示词应含 conflicts');
    assert.ok(stage3Prompt.includes('FILE-B-SNIPPET'), 'Stage3 提示词应含真实文件摘录');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runWork: waitWorker 超时/异常仍统计 token 且无 killWorker 时停止重试防并发写盘', async () => {
  const gw = fakeGateway(plan([{ title: 'A', goal: '写 a', files: ['a.js'] }]));
  let spawns = 0;
  const out = await runWork({
    task: '超时保护',
    root: '/repo',
    gateway: gw,
    budget: createBudget({ maxTotalTokens: 100000 }),
    flagship: 'F',
    lights: ['L'],
    spawnWorker: async () => { spawns += 1; return { ok: true, worker_id: 'w1', child_id: 'c1' }; },
    waitWorker: async () => { throw new Error('wait boom'); },
    usageOf: async () => 25,
  });
  assert.equal(spawns, 1, '无 killWorker 时不得拉起第二个并发 Worker 写同一文件');
  assert.equal(out.results.T1.tokens, 25, 'wait 失败仍应记账已消耗 token');
  assert.equal(out.budget.used, 10 + 25 + 5);
  assert.ok(out.warnings.some((w) => w.code === 'WORKER_NO_KILL'));
  assert.equal(out.status, 'done-with-failures');
});

test('runWork: token 触达硬上限 → 熔断并跳过未派发子任务（保留已完成产物）', async () => {
  const gw = fakeGateway(TWO_SUB_PLAN, { stage1Tokens: 200 });
  let spawns = 0;
  const out = await runWork({
    task: '做个东西',
    root: '/repo',
    gateway: gw,
    budget: createBudget({ maxTotalTokens: 100 }),
    flagship: 'trae-cn/DeepSeek-V4-Pro',
    lights: ['trae-cn/deepseek-v4.1-flash'],
    spawnWorker: async () => { spawns += 1; return { ok: true, worker_id: 'w', child_id: 'c' }; },
    waitWorker: async () => ({ settled: true, worker: { verdict: 'passed', status: 'passed' } }),
    usageOf: async () => 0,
  });
  assert.equal(spawns, 0, '熔断后不得再派发 Worker');
  assert.equal(out.status, 'stopped-budget');
  assert.ok(Object.values(out.results).every((r) => r.status === 'skipped'));
  assert.ok(out.warnings.some((w) => w.code === 'BUDGET_EXCEEDED'));
  assert.ok(out.stage3.includes('熔断'));
});

test('runWork: Stage1 规划出现文件写权限冲突 → 回喂重试后仍失败即抛错', async () => {
  const bad = plan([
    { title: 'A', goal: '写 a', files: ['same.js'] },
    { title: 'B', goal: '写 b', files: ['same.js'] },
  ]);
  const gw = fakeGateway(bad);
  await assert.rejects(
    () => runWork({
      task: '做个东西',
      root: '/repo',
      gateway: gw,
      budget: createBudget({ maxTotalTokens: 100000 }),
      flagship: 'F',
      lights: ['L'],
      spawnWorker: async () => { throw new Error('不应被调用'); },
      waitWorker: async () => ({}),
    }),
    /Stage1 拆解失败/,
  );
  assert.equal(gw.calls.filter((c) => c === 'stage1').length, 2, '应回喂重试一次');
});

test('runWork: Worker 自称达标但总装复核不通过 → 记入 regressions', async () => {
  const gw = fakeGateway(plan([{ title: 'A', goal: '写 a', files: ['a.js'] }]));
  const out = await runWork({
    task: '做个东西',
    root: '/repo',
    gateway: gw,
    budget: createBudget({ maxTotalTokens: 100000 }),
    flagship: 'F',
    lights: ['L'],
    spawnWorker: async () => ({ ok: true, worker_id: 'w', child_id: 'c' }),
    waitWorker: async () => ({ settled: true, worker: { verdict: 'passed', status: 'passed' } }),
    usageOf: async () => 5,
    runChecks: async () => ({ passed: false, unmet: 1, results: [{ passed: false, kind: 'regex_content', target: 'a.js', detail: '未匹配' }] }),
  });
  assert.equal(out.regressions.length, 1);
  assert.ok(out.regressions[0].detail.includes('未匹配'));
  // 总装复核回归存在时不得报 done
  assert.equal(out.status, 'done-with-failures');
});

test('runWork: Stage3 调用异常 → done-with-failures（而非 done）', async () => {
  const gw = fakeGateway(plan([{ title: 'A', goal: '写 a', files: ['a.js'] }]), { stage3Throws: true });
  const out = await runWork({
    task: '做个东西',
    root: '/repo',
    gateway: gw,
    budget: createBudget({ maxTotalTokens: 100000 }),
    flagship: 'F',
    lights: ['L'],
    spawnWorker: async () => ({ ok: true, worker_id: 'w', child_id: 'c' }),
    waitWorker: async () => ({ settled: true, worker: { verdict: 'passed', status: 'passed' } }),
    usageOf: async () => 5,
    runChecks: async () => ({ passed: true, unmet: 0, results: [] }),
  });
  assert.equal(out.results.T1.status, 'passed', '子任务本身是达标的');
  assert.ok(out.stage3.includes('Stage3 调用失败'));
  assert.notEqual(out.status, 'done');
  assert.equal(out.status, 'done-with-failures');
});

test('runWork: Stage3 返回空报告 → done-with-failures', async () => {
  const gw = fakeGateway(plan([{ title: 'A', goal: '写 a', files: ['a.js'] }]), { stage3Empty: true });
  const out = await runWork({
    task: '做个东西',
    root: '/repo',
    gateway: gw,
    budget: createBudget({ maxTotalTokens: 100000 }),
    flagship: 'F',
    lights: ['L'],
    spawnWorker: async () => ({ ok: true, worker_id: 'w', child_id: 'c' }),
    waitWorker: async () => ({ settled: true, worker: { verdict: 'passed', status: 'passed' } }),
    usageOf: async () => 5,
    runChecks: async () => ({ passed: true, unmet: 0, results: [] }),
  });
  assert.equal(out.stage3, '');
  assert.equal(out.status, 'done-with-failures');
});

test('runWork: spawn 失败也走升级重试；两次都失败则子任务 failed', async () => {
  const gw = fakeGateway(plan([{ title: 'A', goal: '写 a', files: ['a.js'] }]));
  const models = [];
  const out = await runWork({
    task: '做个东西',
    root: '/repo',
    gateway: gw,
    budget: createBudget({ maxTotalTokens: 100000 }),
    flagship: 'F',
    lights: ['L'],
    spawnWorker: async (spec) => { models.push(spec.model); return { ok: false, error: 'route 不可用' }; },
    waitWorker: async () => ({}),
    usageOf: async () => 0,
  });
  assert.deepEqual(models, ['L', 'F']);
  assert.equal(out.results.T1.status, 'spawn-failed');
  assert.equal(out.status, 'done-with-failures');
});

test('contractArg: 把子任务契约序列化成 spawn_worker 可用的 JSON', () => {
  const arg = contractArg({ contract: { root: '/repo', checks: [{ kind: 'file_exists', path: 'a.js' }] } });
  const parsed = JSON.parse(arg);
  assert.equal(parsed.root, '/repo');
  assert.equal(parsed.checks.length, 1);
});
