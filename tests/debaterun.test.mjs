/**
 * dsh-dag-fanout / debaterun.test.mjs
 *
 * dag_debate 多轮收敛循环（lib/debaterun.js）单测。
 * 之前只有 debate.js 的纯函数有测试，循环本身（提前收敛、跨轮喂回、状态汇总）没有覆盖。
 *
 * 全部不触网：假网关按 prompt 里的角色标记返回提案 / 评审 / 收敛报告；
 * 个别用例注入假 runDag 来构造「中止」这类真实引擎很难稳定触发的状态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDebateRounds } from '../lib/debaterun.js';

const tmpRoot = () => mkdtempSync(join(tmpdir(), 'debaterun-'));
const DEBATERS = ['m/a', 'm/b', 'm/c'];

/**
 * 假网关。按 prompt 里的角色标记路由：
 *   协调者 → JSON {converged, reason, report}，converged 取自 convergedByRound[第几次综合调用]
 *   评审人 → JSON {critiques[], stance}，逐条覆盖 prompt 里列出的目标
 *   起草人 → 一段 markdown 方案（不含模型名，便于断言匿名）
 * opts.failP: { model, rounds } —— 指定模型在指定轮次的「起草人」调用直接 404。
 */
function debateGateway(opts) {
  const o = opts || {};
  const convergedByRound = o.convergedByRound || [];
  const calls = [];
  let sCalls = 0;
  return {
    calls,
    complete: async ({ model, messages }) => {
      const text = messages.map((m) => String(m.content)).join('\n');
      const rev = /（第 (\d+) 轮修订）/.exec(text);
      const round = rev ? Number(rev[1]) : 1;
      let role = 'other';
      if (text.includes('你是论证团队的协调者')) role = 'S';
      else if (text.includes('你是论证团队中的评审人')) role = 'C';
      else if (text.includes('你是论证团队中的方案起草人')) role = 'P';
      calls.push({ model, role, round, text });

      let out = '';
      if (role === 'P') {
        const pid = /方案起草人 (P\d)/.exec(text)[1];
        if (o.failP && o.failP.model === model && (o.failP.rounds || [1]).includes(round)) {
          throw Object.assign(new Error('HTTP 404 model not found: ' + model), { status: 404 });
        }
        out = '## 核心思路\n方案 ' + pid + ' 第' + round + '轮版本';
      } else if (role === 'C') {
        const m = /逐一评审这些方案（([^）]+)）/.exec(text);
        const targets = m ? m[1].split('、') : [];
        out = JSON.stringify({
          critiques: targets.map((t) => ({ target: t, quote: '原话-' + t, weakness: '弱点-' + t })),
          stance: '立场',
        });
      } else if (role === 'S') {
        const idx = sCalls;
        sCalls += 1;
        out = JSON.stringify({
          converged: convergedByRound[idx] === true,
          reason: '理由' + (idx + 1),
          report: '收敛报告-第' + (idx + 1) + '轮\n## 共识\n- x',
        });
      }
      return { text: out, usage: { total_tokens: 10 }, model, elapsed: 1 };
    },
  };
}

function baseInput(runsRoot, gateway, extra) {
  return {
    idea: '要不要做成插件', debaters: DEBATERS, coordinator: 'm/a', redundant: 1,
    maxRounds: 3, runsRoot, runId: 'deb-test', gateway, pool: [], ...(extra || {}),
  };
}

test('已收敛且还没到轮数上限 → 提前结束，不进入下一轮', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [true] });
    const r = await runDebateRounds(baseInput(runsRoot, gw));
    assert.equal(r.rounds.length, 1);
    assert.equal(r.rounds[0].syn.converged, true);
    assert.equal(r.status, 'done');
    assert.equal(r.aborted, null);
    assert.equal(gw.calls.filter((c) => c.round > 1).length, 0, '没有第 2 轮的任何调用');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('未收敛 → 进入下一轮；提案人拿到自己上一轮的方案 + 只带评审编号的点评 + 上一轮收敛报告', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [false, true] });
    const r = await runDebateRounds(baseInput(runsRoot, gw));
    assert.equal(r.rounds.length, 2);
    assert.equal(r.rounds[1].syn.converged, true);
    assert.ok(r.merged['P1'] && r.merged['P1.r2'], '两轮的节点 id 都在合并视图里（第 2 轮带 .r2 后缀）');

    const p1r2 = gw.calls.find((c) => c.role === 'P' && c.round === 2 && c.text.includes('起草人 P1'));
    assert.ok(p1r2, '第 2 轮 P1 被调用');
    assert.ok(p1r2.text.includes('方案 P1 第1轮版本'), '带上自己上一轮的方案全文');
    assert.ok(p1r2.text.includes('弱点-P1'), '带上别人对 P1 的点评');
    assert.ok(/来自 C[23]/.test(p1r2.text), '点评来源只用评审编号');
    assert.ok(!p1r2.text.includes('弱点-P2'), '不混入针对别人的点评');
    assert.ok(p1r2.text.includes('收敛报告-第1轮'), '带上上一轮收敛报告');
    for (const m of DEBATERS) assert.ok(!p1r2.text.includes(m), '修订提示词里不出现模型真名：' + m);
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('一直未收敛 → 跑满 maxRounds，末轮 converged=false，状态 done', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [false, false] });
    const r = await runDebateRounds(baseInput(runsRoot, gw, { maxRounds: 2 }));
    assert.equal(r.rounds.length, 2);
    assert.equal(r.rounds[1].syn.converged, false);
    assert.equal(r.status, 'done');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('调用数与 token 跨轮累加（每轮 3 提案 + 3 评审 + 1 综合 = 7 次）', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [false, true] });
    const r = await runDebateRounds(baseInput(runsRoot, gw));
    assert.equal(gw.calls.length, 14);
    assert.equal(r.calls, 14);
    assert.equal(r.tokens, 140);
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('回归：本轮有节点失败、协调者仍判定收敛 → 状态必须是 done-with-failures，不能报 done', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [true], failP: { model: 'm/a', rounds: [1] } });
    const r = await runDebateRounds(baseInput(runsRoot, gw));
    assert.equal(r.rounds.length, 1, '收敛后提前结束');
    assert.equal(r.rounds[0].syn.converged, true, '协调者确实判了收敛');
    assert.equal(r.merged['P1'].status, 'failed', 'P1 确实失败了');
    assert.equal(r.rounds[0].status, 'done-with-failures');
    assert.equal(r.status, 'done-with-failures', '汇总状态如实反映失败，不能静默成 done');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

/** 假 runDag + 假读盘：构造「被预算 / 取消中止」的一轮，协调者产物是否收敛由 converged 决定。 */
function abortedStubs(runStatus, aborted, converged) {
  const sOut = JSON.stringify({ converged, reason: 'r', report: '报告' });
  return {
    runDag: async () => ({ status: runStatus, aborted, spent: 3, tokens: { total: 30 }, durationMs: 5 }),
    readOutputs: async () => ({ S: { status: 'ok', output: sOut } }),
  };
}

test('回归：本轮被预算中止、即使协调者产物写着已收敛 → 状态必须是中止，不能报 done', async () => {
  const stubs = abortedStubs('stopped-budget', 'budget', true);
  const r = await runDebateRounds({
    idea: 'x', debaters: DEBATERS, coordinator: 'm/a', redundant: 1, maxRounds: 3,
    runsRoot: 'unused', runId: 'deb-abort', gateway: {}, ...stubs,
  });
  assert.equal(r.rounds.length, 1);
  assert.equal(r.status, 'stopped-budget');
  assert.equal(r.aborted, 'budget');
});

test('被中止且未收敛 → 同样停在本轮并如实报告中止原因', async () => {
  const stubs = abortedStubs('cancelled', 'cancelled', false);
  const r = await runDebateRounds({
    idea: 'x', debaters: DEBATERS, coordinator: 'm/a', redundant: 1, maxRounds: 3,
    runsRoot: 'unused', runId: 'deb-abort2', gateway: {}, ...stubs,
  });
  assert.equal(r.rounds.length, 1);
  assert.equal(r.status, 'cancelled');
  assert.equal(r.aborted, 'cancelled');
});

test('失败粘住：第 1 轮有节点失败、第 2 轮干净且收敛 → 汇总仍是 done-with-failures', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [false, true], failP: { model: 'm/a', rounds: [1] } });
    const r = await runDebateRounds(baseInput(runsRoot, gw));
    assert.equal(r.rounds.length, 2);
    assert.equal(r.rounds[0].status, 'done-with-failures');
    assert.equal(r.rounds[1].status, 'done', '第 2 轮本身是干净的');
    assert.equal(r.status, 'done-with-failures', '第 1 轮的失败不能被后面干净的一轮抹掉');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('跨轮总预算超限熔断：下传剩余额度，第 2 轮轮内即停且单目录 manifest 一致', async () => {
  const runsRoot = tmpRoot();
  try {
    const { readdirSync } = await import('node:fs');
    const { readManifest } = await import('../lib/store.js');
    const gw = debateGateway({ convergedByRound: [false, false] });
    const r = await runDebateRounds(baseInput(runsRoot, gw, {
      maxRounds: 3,
      maxTotalTokens: 100, // 每轮 70 token；第 2 轮只剩 30 额度，轮内 Layer 2 即熔断（不会跑满 140）
    }));
    assert.equal(r.rounds.length, 2, '第 2 轮内剩余额度用尽，不开第 3 轮');
    assert.equal(r.status, 'stopped-tokenbudget');
    assert.equal(r.aborted, 'tokenbudget');
    assert.ok(r.tokens > 100 && r.tokens < 140, '严格剩余额度应在第 2 轮内中止，实际 tokens=' + r.tokens);
    assert.ok(r.rounds[0].pIds && r.rounds[0].pIds.length === 3, '已完成轮次的产物照常保留');
    const dirs = readdirSync(runsRoot);
    assert.deepEqual(dirs, ['deb-test'], '多轮应落在单个 runId 目录，不应生成 .r2 碎片目录');
    const manifest = await readManifest(runsRoot, 'deb-test');
    assert.equal(manifest.status, 'stopped-tokenbudget');
    assert.equal(manifest.rounds, 2);
    assert.ok(manifest.dag.nodes.some((n) => n.id === 'P1.r2'), 'run.json 应包含全部轮次节点');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('回归：redundant=2 综合节点撞上 token 预算时如实返回 stopped-tokenbudget', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [false, false] });
    const r = await runDebateRounds(baseInput(runsRoot, gw, {
      redundant: 2,
      maxRounds: 1,
      maxTotalTokens: 65, // 3 P (30) + 3 C (30) = 60；S(redundant=2) 两份候选触发 >65
    }));
    assert.equal(r.status, 'stopped-tokenbudget');
    assert.equal(r.aborted, 'tokenbudget');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('回归：第 2 轮评审返回裸 P1 或 Participant A 仍归一到 P1.r2 并喂回第 3 轮', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = {
      calls: [],
      complete: async ({ model, messages }) => {
        const text = messages.map((m) => String(m.content)).join('\n');
        const rev = /（第 (\d+) 轮修订）/.exec(text);
        const round = rev ? Number(rev[1]) : 1;
        let role = 'other';
        if (text.includes('你是论证团队的协调者')) role = 'S';
        else if (text.includes('你是论证团队中的评审人')) role = 'C';
        else if (text.includes('你是论证团队中的方案起草人')) role = 'P';
        gw.calls.push({ model, role, round, text });
        if (role === 'P') {
          const pid = /方案起草人 (P\d)/.exec(text)[1];
          return { text: '## 核心思路\n方案 ' + pid + ' 第' + round + '轮', usage: { total_tokens: 10 }, model, elapsed: 1 };
        }
        if (role === 'C') {
          const m = /逐一评审这些方案（([^）]+)）/.exec(text);
          const targets = m ? m[1].split('、') : [];
          // 第 2 轮故意返回裸 P1 / Participant A 别名，验证归一化不丢点评
          const remapped = targets.map((t) => {
            if (t === 'P1.r2') return 'Participant A';
            if (t === 'P2.r2') return 'P2';
            return t;
          });
          return {
            text: JSON.stringify({
              critiques: remapped.map((t) => ({ target: t, quote: '方案', weakness: '别名点评-' + t })),
              stance: '立场',
            }),
            usage: { total_tokens: 10 }, model, elapsed: 1,
          };
        }
        return {
          text: JSON.stringify({ converged: round >= 3, reason: 'r', report: '## 共识\nx' }),
          usage: { total_tokens: 10 }, model, elapsed: 1,
        };
      },
    };
    const r = await runDebateRounds(baseInput(runsRoot, gw, { maxRounds: 3 }));
    assert.equal(r.rounds.length, 3);
    assert.equal(r.status, 'done');
    const p1r3 = gw.calls.find((c) => c.role === 'P' && c.round === 3 && c.text.includes('起草人 P1'));
    assert.ok(p1r3 && p1r3.text.includes('别名点评-Participant A'), 'Participant A 应归一并喂回 P1 第 3 轮');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('回归：超长提案（>=8000 字）在评审与综合阶段内联注入而非 800 字文件指针', async () => {
  const runsRoot = tmpRoot();
  try {
    const LONG_TAIL = 'DEEP-PROPOSAL-MARKER-9988';
    const gw = {
      calls: [],
      complete: async ({ model, messages }) => {
        const text = messages.map((m) => String(m.content)).join('\n');
        let role = 'other';
        if (text.includes('你是论证团队的协调者')) role = 'S';
        else if (text.includes('你是论证团队中的评审人')) role = 'C';
        else if (text.includes('你是论证团队中的方案起草人')) role = 'P';
        gw.calls.push({ model, role, text });
        if (role === 'P') {
          const pid = /方案起草人 (P\d)/.exec(text)[1];
          const body = pid === 'P1' ? ('## 核心思路\n' + '甲'.repeat(8500) + '\n' + LONG_TAIL) : '## 核心思路\n短方案';
          return { text: body, usage: { total_tokens: 10 }, model, elapsed: 1 };
        }
        if (role === 'C') {
          const m = /逐一评审这些方案（([^）]+)）/.exec(text);
          const targets = m ? m[1].split('、') : [];
          return {
            text: JSON.stringify({ critiques: targets.map((t) => ({ target: t, quote: '核心思路', weakness: 'w' })), stance: 's' }),
            usage: { total_tokens: 10 }, model, elapsed: 1,
          };
        }
        return { text: JSON.stringify({ converged: true, reason: 'ok', report: '## 共识\nx' }), usage: { total_tokens: 10 }, model, elapsed: 1 };
      },
    };
    const r = await runDebateRounds(baseInput(runsRoot, gw, { maxRounds: 1 }));
    assert.equal(r.status, 'done');
    const c2 = gw.calls.find((c) => c.role === 'C' && c.model === 'm/b');
    const s = gw.calls.find((c) => c.role === 'S');
    assert.ok(c2 && c2.text.includes(LONG_TAIL), '评审节点应收到超长提案尾部正文');
    assert.ok(!c2.text.includes('[完整产物已存盘]'), '评审节点不应只收到文件引用指针');
    assert.ok(s && s.text.includes(LONG_TAIL), '综合节点应收到超长提案尾部正文');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('轮内 token 闸先爆：maxTokens 下传 runDag，第 1 轮内就超 → 引擎 stopped-tokenbudget 透传（任务2回归）', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [false, false] });
    const r = await runDebateRounds(baseInput(runsRoot, gw, {
      maxRounds: 3,
      maxTotalTokens: 50, // 比一轮 70 还小：引擎轮内闸先在 >50 时熔断
    }));
    assert.equal(r.rounds.length, 1);
    assert.equal(r.status, 'stopped-tokenbudget');
    assert.equal(r.aborted, 'tokenbudget');
    assert.ok(r.tokens >= 50, '轮内熔断时的消耗如实上报（>= 上限）');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('跨轮总调用数超限熔断：maxTotalCalls 比一轮实际调用还小 → stopped-budget（任务2回归）', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [false, false] });
    const r = await runDebateRounds(baseInput(runsRoot, gw, {
      maxRounds: 3,
      maxTotalCalls: 5, // 每轮 7 次调用，第 1 轮结束就超
    }));
    assert.equal(r.rounds.length, 1);
    assert.equal(r.status, 'stopped-budget');
    assert.equal(r.aborted, 'budget');
    assert.equal(r.calls, 7, '调用数如实累计');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('预算上限足够大时不误伤：跨轮 3 轮全部跑完，状态 done（防回归：闸不能过紧）', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = debateGateway({ convergedByRound: [false, false] });
    const r = await runDebateRounds(baseInput(runsRoot, gw, {
      maxRounds: 3,
      maxTotalTokens: 100000,
      maxTotalCalls: 100000,
    }));
    assert.equal(r.rounds.length, 3);
    assert.equal(r.status, 'done');
    assert.equal(r.aborted, null);
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

