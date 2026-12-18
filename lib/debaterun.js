/**
 * dsh-dag-fanout / debaterun.js
 *
 * dag_debate 多轮收敛的编排层。从 index.js 的 execute 里抽出来，沿用 workrun.js 的做法：
 * 外部能力（runDag / 读产物）可注入，因此可以在 Node 里用假网关直接单测，不依赖 ctx。
 *
 * 每轮一次 runDag，写进同一个 run 目录；round>1 的节点 id 带 .rN 后缀，避免覆盖上一轮。
 * 轮与轮之间：提案人拿到「自己上一轮的方案 + 别人对自己的点评（只带评审编号） + 上一轮收敛报告」。
 */
import { runDag as defaultRunDag } from './engine.js';
import { buildRoundDag, parseCritiques, parseSynthesis } from './debate.js';
import { readAllNodeOutputs as defaultReadOutputs } from './store.js';

/**
 * input: { idea, debaters, hint?, coordinator, redundant?, maxRounds, runsRoot, runId,
 *          gateway, pool?, concurrency?, maxTotalCalls?, maxTotalTokens?,
 *          runDag?, readOutputs? }
 * 返回 { rounds（逐轮元信息）, merged（各轮节点产物合并视图）, status, aborted, calls, tokens, durationMs }。
 */
export async function runDebateRounds(input) {
  const i = input || {};
  const runDag = i.runDag || defaultRunDag;
  const readOutputs = i.readOutputs || defaultReadOutputs;
  const { idea, debaters, coordinator, runsRoot, runId, gateway } = i;
  const maxRounds = Math.max(1, Math.round(Number(i.maxRounds) || 1));

  const allRoundMeta = [];
  const acc = { calls: 0, tokens: 0, durationMs: 0, status: 'done', aborted: null };
  const runIdForRound = (r) => (r === 1 ? runId : runId + '.r' + r);

  /* 任务2：跨轮全局预算闸。
   * 引擎 runDag 的 budget 每轮独立重建（单轮 estimate x budgetSlack + failover 余量），
   * 不跨轮累计——没有 acc 层的闸，5 轮辩论就是 5 倍预算超支。这里对「总调用数 +
   * 总 token」两道上限做跨轮累计校验：每轮启动前 + 结束后各查一次；触发即置
   * stopped-budget / stopped-tokenbudget 并终止，已完成轮次的产物照常保留（不删目录）。
   * maxTotalTokens 同时下传给 runDag（单轮 token 闸吃到同一上限，轮内先爆先停）。 */
  const maxTotalCalls = Number.isFinite(Number(i.maxTotalCalls)) && Number(i.maxTotalCalls) > 0
    ? Math.round(Number(i.maxTotalCalls)) : null;
  const maxTotalTokens = Number.isFinite(Number(i.maxTotalTokens)) && Number(i.maxTotalTokens) > 0
    ? Math.round(Number(i.maxTotalTokens)) : null;
  const stopForBudget = () => {
    if (maxTotalTokens !== null && acc.tokens > maxTotalTokens) {
      acc.status = 'stopped-tokenbudget';
      acc.aborted = 'tokenbudget';
      return true;
    }
    if (maxTotalCalls !== null && acc.calls > maxTotalCalls) {
      acc.status = 'stopped-budget';
      acc.aborted = 'budget';
      return true;
    }
    return false;
  };

  for (let round = 1; round <= maxRounds; round += 1) {
    if (stopForBudget()) break; // 每轮启动前：累计消耗已超总上限就不开新一轮
    let prevProposals = null;
    let prevComments = null;
    let prevSynthesis = null;
    if (round > 1) {
      const prev = allRoundMeta[round - 2];
      const prevOut = await readOutputs(runsRoot, runIdForRound(round - 1));
      prevProposals = (prev.pIds || []).map((pid) => (prevOut[pid] && prevOut[pid].output) || '');
      prevComments = (prev.pIds || []).map((pid) => {
        const list = [];
        for (const cid of (prev.cIds || [])) {
          const env = prevOut[cid];
          if (!env || env.status !== 'ok') continue;
          for (const c of parseCritiques(env.output || '')) {
            // 匿名盲评：喂回下一轮提案人的点评只带评审编号，不带模型真名（真名只在 REPORT.md 恢复）。
            if (c.target === pid) list.push({ from: cid, quote: c.quote, weakness: c.weakness });
          }
        }
        return list;
      });
      prevSynthesis = prev.syn ? prev.syn.report : null;
    }
    const { dag, pIds, cIds, sId } = buildRoundDag({
      idea, debaters, hint: i.hint ? String(i.hint) : '', coordinator, redundant: i.redundant,
      round, prevProposals, prevComments, prevSynthesis,
    });
    const rid = runIdForRound(round);
    const result = await runDag({ dag, gateway, runsRoot, pool: i.pool, concurrency: i.concurrency, runId: rid, maxTokens: maxTotalTokens });
    acc.calls += result.spent;
    acc.tokens += result.tokens ? result.tokens.total : 0;
    acc.durationMs += result.durationMs;
    const out = await readOutputs(runsRoot, rid);
    const sEnv = out[sId];
    const syn = parseSynthesis(sEnv && sEnv.status === 'ok' ? sEnv.output : '');
    allRoundMeta.push({ round, pIds, cIds, sId, syn, status: result.status, sEnv });
    // 先结算本轮状态，再看是否提前收敛：协调者说「已收敛」不能抹掉本轮的失败或中止。
    if (result.aborted || (result.status !== 'done' && result.status !== 'done-with-failures')) {
      acc.status = result.status;
      acc.aborted = result.aborted || result.status;
      break;
    }
    // 失败粘住：任何一轮有节点失败，汇总状态就不能因为后面的轮次干净而回到 done。
    if (result.status === 'done-with-failures') acc.status = 'done-with-failures';
    // 每轮结束后：累计已超总上限就不开下一轮（本轮元信息与产物已完整记录）。
    if (stopForBudget()) break;
    if (round < maxRounds && syn.converged === true) break;
    // 先结算本轮状态，再看是否提前收敛：协调者说「已收敛」不能抹掉本轮的失败或中止。
    if (result.aborted || (result.status !== 'done' && result.status !== 'done-with-failures')) {
      acc.status = result.status;
      acc.aborted = result.aborted || result.status;
      break;
    }
    // 失败粘住：任何一轮有节点失败，汇总状态就不能因为后面的轮次干净而回到 done。
    if (result.status === 'done-with-failures') acc.status = 'done-with-failures';
    if (round < maxRounds && syn.converged === true) break;
  }

  // 把各轮产物合并进一份 outputs 视图供渲染（跨 run 目录聚合）。
  const merged = {};
  for (const rm of allRoundMeta) {
    Object.assign(merged, await readOutputs(runsRoot, runIdForRound(rm.round)));
  }
  return {
    rounds: allRoundMeta,
    merged,
    status: acc.status,
    aborted: acc.aborted,
    calls: acc.calls,
    tokens: acc.tokens,
    durationMs: acc.durationMs,
  };
}
