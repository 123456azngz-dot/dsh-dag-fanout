/**
 * debate.js 单测：pickDebaters / buildDebateDag / extractSection /
 * countItems / parseCritiques / renderDebateReport（团队结构版）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROPOSAL_SECTIONS,
  SYNTHESIS_SECTIONS,
  ROLES,
  pickDebaters,
  buildDebateDag,
  buildRoundDag,
  parseSynthesis,
  extractSection,
  countItems,
  parseCritiques,
  renderDebateReport,
  modelFamily,
} from '../lib/debate.js';

test('pickDebaters: 空池抛错', () => {
  assert.throws(() => pickDebaters([], 3), /模型池为空/);
});

test('pickDebaters: n 夹紧 2-5', () => {
  const pool = ['a/one', 'b/two', 'c/three', 'd/four', 'e/five', 'f/six', 'g/seven'];
  assert.equal(pickDebaters(pool, 99).length, 5);
  assert.equal(pickDebaters(pool, 0).length, 3);
  assert.equal(pickDebaters(pool, 1.4).length, 2);
});

const familyOf = modelFamily;

test('pickDebaters: 家族分散优先且不重复（网关前缀不是家族）', () => {
  const pool = ['trae-cn/x', 'trae-cn/y', 'codebuddy-cn/z', 'loomy/w', 'trae-cn/v', 'raccoon/u'];
  const got = pickDebaters(pool, 4);
  const fams = got.map(familyOf);
  assert.equal(new Set(fams).size, 4, '四个辩手应来自四个不同模型家族: ' + JSON.stringify(got));
  assert.ok(got.includes('codebuddy-cn/z'));
});

test('pickDebaters: 同一家族换网关也不得同时上场（含 sn- 前缀与数字紧邻型号）', () => {
  const pool = ['trae-cn/deepseek-v4.1-flash', 'raccoon/sn-deepseek-v4-1-flash-1017', 'raccoon/sn-glm-5-3', 'codebuddy-cn/kimi-k3.1-pro'];
  const got = pickDebaters(pool, 3);
  const fams = got.map(familyOf);
  assert.equal(new Set(fams).size, 3);
  assert.equal(got.filter((m) => familyOf(m) === 'deepseek').length, 1);
  assert.equal(modelFamily('raccoon/sn-deepseek-v4-1-flash-1017'), 'deepseek');
  assert.equal(modelFamily('raccoon/sn-glm-5-3'), 'glm');
  assert.equal(modelFamily('loomy/qwen3.8-flash'), 'qwen');
  assert.equal(modelFamily('trae-cn/qwen-3.7-plus'), 'qwen');
  assert.equal(modelFamily('codebuddy-cn/hy4flash'), 'hy');
  assert.equal(modelFamily('codebuddy-cn/hy4std'), 'hy');
  assert.equal(modelFamily('trae-cn/Doubao-Seed-2.0-Code'), 'doubao');
  assert.equal(modelFamily('trae-cn/seed-code-pro-0430'), 'doubao');
});

test('pickDebaters: 池不足报错', () => {
  assert.throws(() => pickDebaters(['a/one'], 3), /不足/);
});

test('buildDebateDag: 3 辩手产出 2n+1 节点（P + C + S），C 依赖 P，S 依赖全部', () => {
  const { dag, pIds, cIds, coordinator } = buildDebateDag({
    idea: '做一个记账小程序',
    debaters: ['trae-cn/x', 'codebuddy-cn/y', 'loomy/z'],
  });
  assert.equal(dag.nodes.length, 7);
  assert.deepEqual(pIds, ['P1', 'P2', 'P3']);
  assert.deepEqual(cIds, ['C1', 'C2', 'C3']);
  assert.equal(coordinator, 'trae-cn/x');
  const ps = dag.nodes.filter((n) => n.id.startsWith('P'));
  const cs = dag.nodes.filter((n) => n.id.startsWith('C'));
  const ss = dag.nodes.filter((n) => n.id === 'S');
  assert.equal(ps.length, 3);
  assert.equal(cs.length, 3);
  assert.equal(ss.length, 1);
  for (const c of cs) assert.deepEqual(c.deps, ['P1', 'P2', 'P3']);
  for (const p of ps) assert.deepEqual(p.deps, []);
  assert.deepEqual(ss[0].deps, ['P1', 'P2', 'P3', 'C1', 'C2', 'C3']);
  assert.equal(ss[0].redundant, 2);
  assert.equal(ss[0].judge, null);
  assert.match(dag.task, /可行性论证会/);
  // 提案 prompt 不再含强制视角
  assert.doesNotMatch(ps[0].prompt, /成本优先/);
  assert.doesNotMatch(ps[0].prompt, /优化视角/);
  for (const s of PROPOSAL_SECTIONS) assert.ok(ps[0].prompt.includes('## ' + s));
  // 评审节点挂 JSON 硬契约
  for (let i = 0; i < cs.length; i += 1) {
    const c = cs[i];
    assert.equal(c.outputContract.type, 'json');
    assert.deepEqual(c.outputContract.required, ['critiques', 'stance']);
    assert.deepEqual(c.outputContract.each, { key: 'critiques', required: ['target', 'quote', 'weakness'] });
    // 评审人只评审他人方案（不评审自己），prompt 应列出其余全部方案
    const own = 'P' + (i + 1);
    const others = ['P1', 'P2', 'P3'].filter((p) => p !== own);
    assert.ok(c.prompt.includes(others.join('、')), '评审人应列出待评审方案 ' + others.join('、'));
  }
});

test('buildDebateDag: 指定 coordinator 与 redundant', () => {
  const { dag, coordinator } = buildDebateDag({
    idea: 'x',
    debaters: ['a/1', 'b/2', 'c/3'],
    coordinator: 'c/3',
    redundant: 3,
  });
  assert.equal(coordinator, 'c/3');
  const s = dag.nodes.find((n) => n.id === 'S');
  assert.equal(s.model, 'c/3');
  assert.equal(s.redundant, 3);
});

test('buildDebateDag: 非法输入抛错', () => {
  assert.throws(() => buildDebateDag({ idea: '', debaters: ['a/1', 'b/2'] }), /idea 必填/);
  assert.throws(() => buildDebateDag({ idea: 'x', debaters: ['a/1'] }), /至少需要 2 个/);
  assert.throws(() => buildDebateDag({ idea: 'x', debaters: ['a/1','b/2','c/3','d/4','e/5','f/6'] }), /最多 5 个/);
});

test('extractSection: 提取章节、多章节边界、缺失返回 null', () => {
  const doc = [
    '# 标题',
    '## 核心思路',
    '用 KV 存账。',
    '## 实施步骤',
    '1. 建表',
    '2. 写 UI',
    '## 所需资源与成本',
    '一人两周。',
  ].join('\n');
  assert.equal(extractSection(doc, '核心思路'), '用 KV 存账。');
  assert.equal(extractSection(doc, '实施步骤'), '1. 建表\n2. 写 UI');
  assert.equal(extractSection(doc, '不存在'), null);
  assert.equal(extractSection('', 'x'), null);
});

test('countItems: 有序+无序列表计数', () => {
  const t = ['1. 甲', '2. 乙', '- 丙', '* 丁', '正文不算'].join('\n');
  assert.equal(countItems(t), 4);
  assert.equal(countItems(''), 0);
  assert.equal(countItems(null), 0);
});

test('parseCritiques: 解析 JSON 评审输出', () => {
  const t = JSON.stringify({
    critiques: [
      { target: 'P2', quote: '原话乙', weakness: '缓存设计好。' },
      { target: 'P3', quote: '原话丙', weakness: '成本偏高。' },
    ],
    stance: '坚持原案。',
  });
  const got = parseCritiques(t);
  assert.equal(got.length, 2);
  assert.equal(got[0].target, 'P2');
  assert.equal(got[0].quote, '原话乙');
  assert.equal(got[0].weakness, '缓存设计好。');
  assert.equal(got[1].target, 'P3');
});

test('parseCritiques: 兼容旧 markdown 格式', () => {
  const t = [
    '### 对 P1 的点评',
    '> 原话甲',
    '弱点：没有备份。',
    '### 对 P2 的点评',
    '> 原话乙',
    '亮点：缓存设计好。',
    '## 我的立场',
    '坚持原案。',
  ].join('\n');
  const got = parseCritiques(t);
  assert.equal(got.length, 2);
  assert.equal(got[0].target, 'P1');
  assert.ok(got[0].weakness.includes('没有备份'));
  assert.equal(got[1].target, 'P2');
});

test('renderDebateReport: 卡片+点评+收敛报告+对比表+中性声明', () => {
  const mk = (core, steps, risks, res) => [
    '## 核心思路', core, '## 实施步骤', ...steps, '## 主要风险与局限', ...risks, '## 所需资源与成本', res,
  ].join('\n');
  const outputs = {
    P1: { status: 'ok', model: 'a/1', output: mk('A案。', ['1. x', '2. y'], ['- r1', '- r2'], '两人三月。') },
    P2: { status: 'ok', model: 'b/2', output: mk('B案。', ['1. p'], ['- q'], '') },
    C1: { status: 'ok', model: 'a/1', output: JSON.stringify({ critiques: [{ target: 'P2', quote: 'B案。', weakness: '步骤太少。' }], stance: '坚持。' }) },
    C2: { status: 'ok', model: 'b/2', output: JSON.stringify({ critiques: [{ target: 'P1', quote: 'A案。', weakness: '成本偏乐观。' }], stance: '吸收。' }) },
    S: { status: 'ok', model: 'a/1', output: '## 共识\n无\n## 不可调和分歧\n无\n## 关键假设\n无\n## 条件性建议\n无\n## 待用户拍板\n无' },
  };
  const report = renderDebateReport(outputs, ['a/1', 'b/2'], { idea: '测试议题' });
  assert.match(report, /方案 P1/);
  assert.match(report, /来自 C2/);
  assert.match(report, /成本偏乐观/);
  assert.match(report, /收敛报告（协调者）/);
  assert.match(report, /中性对比表/);
  assert.match(report, /裁决留白/);
  assert.match(report, /团队结构/);
  assert.match(report, /\| P1 \| a\/1 \| 2 \| 2 \| 两人三月。 \|/);
  assert.match(report, /\| P2 \| b\/2 \| 1 \| 1 \| — \|/);
});

test('renderDebateReport: 引用未在原方案出现则标注警告', () => {
  const outputs = {
    P1: { status: 'ok', model: 'a/1', output: '## 核心思路\n真话真话。' },
    P2: { status: 'ok', model: 'b/2', output: '## 核心思路\nB案。' },
    C1: { status: 'ok', model: 'a/1', output: JSON.stringify({ critiques: [{ target: 'P2', quote: '这句根本不存在', weakness: '行。' }], stance: 'x' }) },
    C2: { status: 'ok', model: 'b/2', output: JSON.stringify({ critiques: [{ target: 'P1', quote: '真话真话。', weakness: '行。' }], stance: 'x' }) },
  };
  const report = renderDebateReport(outputs, ['a/1', 'b/2'], { idea: 'x' });
  assert.match(report, /疑似未引用原话/);
});

test('renderDebateReport: 失败辩手与失败综合组显式警告，不冒充成功', () => {
  const outputs = {
    P1: { status: 'failed', error: 'boom' },
    P2: { status: 'ok', model: 'b/2', output: '## 核心思路\nB案。' },
    C1: { status: 'ok', model: 'a/1', output: JSON.stringify({ critiques: [], stance: 'x' }) },
    C2: { status: 'failed', error: 'boom2' },
    S: { status: 'failed', error: 'boom3' },
  };
  const report = renderDebateReport(outputs, ['a/1', 'b/2'], { idea: 'x' });
  assert.match(report, /未能产出方案：boom/);
  assert.match(report, /未能产出收敛报告：boom3/);
  assert.match(report, /收到的点评（0 条）/);
});


/* ---------------- 多轮收敛新增测试 ---------------- */

test('buildRoundDag: round>1 节点 id 带 .rN 后缀，提案 prompt 走修订模式', () => {
  const { dag, pIds, cIds, sId } = buildRoundDag({
    idea: '做一个记账小程序',
    debaters: ['a/1', 'b/2', 'c/3'],
    round: 2,
    prevProposals: ['## 核心思路\n甲', '## 核心思路\n乙', '## 核心思路\n丙'],
    prevComments: [[{ from: 'C1', quote: '甲', weakness: '太慢' }], [], []],
    prevSynthesis: '## 共识\n无',
  });
  assert.deepEqual(pIds, ['P1.r2', 'P2.r2', 'P3.r2']);
  assert.deepEqual(cIds, ['C1.r2', 'C2.r2', 'C3.r2']);
  assert.equal(sId, 'S.r2');
  const p2 = dag.nodes.find((n) => n.id === 'P1.r2');
  assert.match(p2.prompt, /第 2 轮修订/);
  assert.match(p2.prompt, /来自 C1/);
  assert.match(p2.prompt, /太慢/);
  assert.match(p2.prompt, /上一轮的收敛报告/);
  const s = dag.nodes.find((n) => n.id === 'S.r2');
  assert.equal(s.outputContract.type, 'json');
  assert.deepEqual(s.outputContract.required, ['converged', 'reason', 'report']);
});

test('buildRoundDag: round=1 与 buildDebateDag 等价', () => {
  const a = buildRoundDag({ idea: 'x', debaters: ['a/1', 'b/2'], round: 1 });
  const b = buildDebateDag({ idea: 'x', debaters: ['a/1', 'b/2'] });
  assert.deepEqual(a.dag, b.dag);
  assert.deepEqual(a.pIds, b.pIds);
  assert.deepEqual(a.cIds, b.cIds);
  assert.equal(a.sId, b.sId);
});

test('parseSynthesis: 解析 JSON converged 报告', () => {
  const t = JSON.stringify({ converged: false, reason: '还有分歧', report: '## 共识\n无' });
  const got = parseSynthesis(t);
  assert.equal(got.converged, false);
  assert.equal(got.reason, '还有分歧');
  assert.match(got.report, /## 共识/);
});

test('parseSynthesis: 非 JSON 回退为纯 markdown，converged=null', () => {
  const got = parseSynthesis('## 共识\n第一条');
  assert.equal(got.converged, null);
  assert.equal(got.report, '## 共识\n第一条');
});

test('renderDebateReport: 多轮报告带第 N 轮标题与最终对比表', () => {
  const mk = (core) => ['## 核心思路', core, '## 实施步骤', '1. x', '## 主要风险与局限', '- r', '## 所需资源与成本', '两人'].join('\n');
  const syn1 = JSON.stringify({ converged: false, reason: '继续', report: '## 共识\n无\n## 不可调和分歧\n无\n## 关键假设\n无\n## 条件性建议\n无\n## 待用户拍板\n无' });
  const syn2 = JSON.stringify({ converged: true, reason: '收敛', report: '## 共识\n达成\n## 不可调和分歧\n无\n## 关键假设\n无\n## 条件性建议\n无\n## 待用户拍板\n无' });
  const outputs = {
    P1: { status: 'ok', model: 'a/1', output: mk('初稿一') },
    P2: { status: 'ok', model: 'b/2', output: mk('初稿二') },
    C1: { status: 'ok', model: 'a/1', output: JSON.stringify({ critiques: [{ target: 'P2', quote: '初稿二', weakness: '慢' }], stance: 'x' }) },
    C2: { status: 'ok', model: 'b/2', output: JSON.stringify({ critiques: [{ target: 'P1', quote: '初稿一', weakness: '贵' }], stance: 'x' }) },
    S: { status: 'ok', model: 'a/1', output: syn1 },
    'P1.r2': { status: 'ok', model: 'a/1', output: mk('修订一') },
    'P2.r2': { status: 'ok', model: 'b/2', output: mk('修订二') },
    'C1.r2': { status: 'ok', model: 'a/1', output: JSON.stringify({ critiques: [{ target: 'P2.r2', quote: '修订二', weakness: '好' }], stance: 'x' }) },
    'C2.r2': { status: 'ok', model: 'b/2', output: JSON.stringify({ critiques: [{ target: 'P1.r2', quote: '修订一', weakness: '好' }], stance: 'x' }) },
    'S.r2': { status: 'ok', model: 'a/1', output: syn2 },
  };
  const allRoundMeta = [
    { round: 1, pIds: ['P1', 'P2'], cIds: ['C1', 'C2'], sId: 'S', syn: parseSynthesis(syn1) },
    { round: 2, pIds: ['P1.r2', 'P2.r2'], cIds: ['C1.r2', 'C2.r2'], sId: 'S.r2', syn: parseSynthesis(syn2) },
  ];
  const report = renderDebateReport(outputs, ['a/1', 'b/2'], { idea: 'x', allRoundMeta });
  assert.match(report, /2 轮收敛/);
  assert.match(report, /## 第 1 轮（初稿）/);
  assert.match(report, /## 第 2 轮（修订稿）/);
  assert.match(report, /方案 P1\.r2/);
  assert.match(report, /✅ 本轮判定：已收敛/);
  // 最终对比表取最后一轮节点
  assert.match(report, /\| P1\.r2 \| a\/1 \| 1 \| 1 \| 两人 \|/);
});

test('renderDebateReport: 单轮无 allRoundMeta 仍兼容旧调用', () => {
  const outputs = { P1: { status: 'ok', model: 'a/1', output: '## 核心思路\nA' }, P2: { status: 'ok', model: 'b/2', output: '## 核心思路\nB' } };
  const report = renderDebateReport(outputs, ['a/1', 'b/2'], { idea: 'x' });
  assert.match(report, /方案 P1/);
  assert.match(report, /中性对比表/);
  assert.doesNotMatch(report, /第 1 轮/);
});
