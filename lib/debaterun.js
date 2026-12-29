/**
 * dsh-dag-fanout / debaterun.js
 *
 * dag_debate 多轮收敛的编排层。从 index.js 的 execute 里抽出来，沿用 workrun.js 的做法：
 * 外部能力（runDag / 读产物）可注入，因此可以在 Node 里用假网关直接单测，不依赖 ctx。
 *
 * 每轮一次 runDag，写进同一个 run 目录；round>1 的节点 id 带 .rN 后缀，避免覆盖上一轮。
 * 轮与轮之间：提案人拿到「自己上一轮的方案 + 别人对自己的点评（只带评审编号） + 上一轮收敛报告」。
 */
import { runDag as defaultRunDag, renderSummary } from './engine.js';
import { buildRoundDag, parseCritiques, parseSynthesis, normalizeCritiqueTarget } from './debate.js';
import { readAllNodeOutputs as defaultReadOutputs, runPaths, updateManifest, writeSummary } from './store.js';
import { readJsonOrNull } from './fsutil.js';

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
  const tokenBreakdown = { prompt: 0, completion: 0, total: 0 };
  const counts = { ok: 0, failed: 0, skipped: 0 };
  const allNodes = [];
  const allLayers = [];
  const mergedResults = {};
  // buildRoundDag 已为 round>1 的节点 id 加 .rN 后缀，nodes/*.json 与 artifacts/*.md 天然不冲突，统一落主 runId 目录。
  const runIdForRound = () => runId;

  /* 跨轮全局预算闸：
   * 下传给每轮 runDag 的 maxTokens 为剩余额度（maxTotalTokens - acc.tokens），防止每轮重新花满上限；
   * 每轮启动前 + 结束后再做一次跨轮累计校验，触发即置 stopped-budget / stopped-tokenbudget 并保留已完成轮次产物。 */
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
    if (maxTotalTokens !== null && acc.tokens >= maxTotalTokens) {
      acc.status = 'stopped-tokenbudget';
      acc.aborted = 'tokenbudget';
      break;
    }
    let prevProposals = null;
    let prevComments = null;
    let prevSynthesis = null;
    if (round > 1) {
      const prev = allRoundMeta[round - 2];
      const prevOut = await readOutputs(runsRoot, runIdForRound(round - 1));
      const prevPids = prev.pIds || [];
      prevProposals = prevPids.map((pid) => (prevOut[pid] && prevOut[pid].output) || '');
      prevComments = prevPids.map((pid) => {
        const list = [];
        for (const cid of (prev.cIds || [])) {
          const env = prevOut[cid];
          if (!env || env.status !== 'ok') continue;
          for (const c of parseCritiques(env.output || '')) {
            // 匿名盲评：喂回下一轮提案人的点评只带评审编号，不带模型真名（真名只在 REPORT.md 恢复）。
            const target = normalizeCritiqueTarget(c.target, prevPids);
            if (target === pid) list.push({ from: cid, quote: c.quote, weakness: c.weakness });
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
    const roundMaxTokens = maxTotalTokens !== null ? (maxTotalTokens - acc.tokens) : undefined;
    const result = await runDag({ dag, gateway, runsRoot, pool: i.pool, concurrency: i.concurrency, runId: rid, maxTokens: roundMaxTokens });
    acc.calls += result.spent;
    const roundTok = result.tokens || null;
    acc.tokens += roundTok ? (roundTok.total || 0) : 0;
    tokenBreakdown.prompt += roundTok ? (roundTok.prompt || 0) : 0;
    tokenBreakdown.completion += roundTok ? (roundTok.completion || 0) : 0;
    tokenBreakdown.total = acc.tokens;
    acc.durationMs += result.durationMs;
    counts.ok += Number(result.ok) || 0;
    counts.failed += Number(result.failed) || 0;
    counts.skipped += Number(result.skipped) || 0;
    for (const n of (dag.nodes || [])) {
      allNodes.push({
        id: n.id, kind: n.kind, model: n.model, deps: n.deps,
        redundant: n.redundant, judge: n.judge || null, label: n.label || null, command: n.command || null,
      });
    }
    if (Array.isArray(result.layers)) allLayers.push(...result.layers);
    if (result.nodes && typeof result.nodes === 'object') Object.assign(mergedResults, result.nodes);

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
  }

  // 所有轮次均落在主 runId 目录，读取一次即可拿到完整节点视图。
  const merged = await readOutputs(runsRoot, runId);

  if (!i.runDag && allRoundMeta.length > 0) {
    const paths = runPaths(runsRoot, runId);
    const existingManifest = await readJsonOrNull(paths.manifest).catch(() => null);
    if (existingManifest) {
      const taskText = '可行性论证会：' + String(idea || '').trim();
      await updateManifest(runsRoot, runId, {
        kind: 'debate',
        task: taskText,
        status: acc.status,
        aborted: acc.aborted,
        rounds: allRoundMeta.length,
        spent: acc.calls,
        tokens: tokenBreakdown,
        durationMs: acc.durationMs,
        counts,
        dag: { task: taskText, nodes: allNodes },
        layers: allLayers,
      });
      await writeSummary(paths, renderSummary({
        runId,
        nodes: merged,
        layers: allLayers,
        estimate: { calls: acc.calls, limit: maxTotalCalls != null ? maxTotalCalls : acc.calls },
        spent: acc.calls,
        ok: counts.ok,
        failed: counts.failed,
        skipped: counts.skipped,
        tokens: tokenBreakdown,
        maxTokens: maxTotalTokens,
        durationMs: acc.durationMs,
        status: acc.status,
      }, { task: taskText, nodes: allNodes })).catch(() => {});
    }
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
