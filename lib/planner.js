/**
 * dsh-dag-fanout / planner.js
 *
 * 内置 planner：任务描述 -> 模型产 DAG -> 严格校验 -> 渲染确认表（Q11=C、Q23=A）。
 * 严格校验失败会把错误回喂重试一次；仍失败就报错并附原始输出，不做宽松降级。
 */

import { normalizeDag, topoLayers, estimateCalls, LIMITS, checkShellCommand } from './engine.js';

export const PLANNER_SYSTEM = [
  '你是一个 DAG 规划器。把用户任务拆成可由多个模型并行执行的有向无环图。',
  '只输出一个 JSON 对象，不要输出解释、不要用 markdown 代码块包裹。',
  'JSON 结构：{"task": string, "nodes": [{"id": string, "kind": "text"|"agent"|"shell", "model"?: string, "command"?: string, "prompt"?: string, "deps": string[], "label"?: string}]}',
  '规则：',
  '1. id 用大写英文/数字/下划线，2-16 字符，语义化（如 SPEC、STORE、UI、ASSEMBLE、VERIFY）。',
  '2. 没有依赖的节点 deps 为 []。只能引用同一张图里已定义的 id，禁止环。',
  '3. model 必须从给定模型池里原样挑选；不同节点可以用不同模型。',
  '4. prompt 是给该节点模型的完整指令，要自包含：说清输入（上游会给）、要产出什么、格式要求。不要写「见上文」这种依赖对话的措辞。',
  '5. 节点数量 3-8 个，层数尽量少以放大并发。能并行的必须并行（同一层多个节点）。',
  '6. 不要写「汇总所有上游」这种空话节点；每个节点必须产出可交付的具体内容。',
  '7. 输出会被下一个节点直接使用，所以要求结构化、完整、无占位符。',
  '8. shell 节点给 command 一条命令（model 省略），只用于确定性的只读检查：查看、统计、比对文件内容。安全约束（硬性）：只能使用这些程序 —— cat head tail wc ls stat file du df realpath basename dirname grep rg sort uniq cut tr diff jq sha256sum echo printf date sleep，以及 git 的只读子命令（find/sed/awk 具备子命令执行或改写文件的能力，一律被拒）（status/log/diff/show/ls-files/rev-parse…）。禁止解释器与壳（node/python/sh/bash/perl/ruby/php 等一律被拒）、禁止写盘与删除（rm/mv/cp/mkdir/touch/tee/ln 等一律被拒）、禁止网络（curl/wget/nc/ssh 等一律被拒）。命令是 argv 形式、不经 shell，不支持管道/重定向/变量展开/命令替换；文件路径只用相对路径且必须落在本次 run 的 artifacts 目录内。只有任务确实需要「真的执行」时才用 shell 节点。',
].join('\n');

export function buildPlannerMessages({ task, pool, maxNodes, hint }) {
  const limit = maxNodes || 8;
  const poolLines = pool.map((m) => '- ' + m).join('\n');
  const parts = [];
  parts.push('# 任务');
  parts.push(task);
  parts.push('');
  if (hint) { parts.push('# 额外要求'); parts.push(hint); parts.push(''); }
  parts.push('# 可用模型池（共 ' + pool.length + ' 个，model 字段必须原样取自这里）');
  parts.push(poolLines);
  parts.push('');
  parts.push('# 约束');
  parts.push('- 节点数不超过 ' + limit + '。');
  parts.push('- 只有真正没有依赖的节点才放进第一层。');
  parts.push('- 直接输出 JSON，第一个字符必须是 {，最后一个字符必须是 }。');
  return [
    { role: 'system', content: PLANNER_SYSTEM },
    { role: 'user', content: parts.join('\n') },
  ];
}

/** 从模型输出里抠出 JSON 对象：容忍代码块包裹与前后废话，但要求能 parse。 */
export function extractJson(text) {
  const s = String(text == null ? '' : text).trim();
  const fence = String.fromCharCode(96).repeat(3);
  const fenceRe = new RegExp(fence + '(?:json)?\\s*([\\s\\S]*?)' + fence, 'i');
  const m = fenceRe.exec(s);
  const candidates = [];
  if (m) candidates.push(m[1].trim());
  candidates.push(s);
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(s.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* try next */ }
  }
  return null;
}

export class PlanError extends Error {
  constructor(message, extra) {
    super(message);
    this.name = 'PlanError';
    Object.assign(this, extra || {});
  }
}

/**
 * 严格校验（Q23=A）：缺字段、未知模型、环、非法 id 一律报错，不填默认值。
 */
export function validatePlan(raw, options) {
  const opts = options || {};
  const pool = opts.pool;
  const maxNodes = opts.maxNodes || 8;
  if (!raw || typeof raw !== 'object') throw new PlanError('planner output is not a JSON object');
  const problems = [];
  const poolSet = pool ? new Set(pool) : null;

  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    throw new PlanError('planner output has no "nodes" array');
  }
  if (raw.nodes.length > maxNodes) {
    problems.push('节点数 ' + raw.nodes.length + ' 超过上限 ' + maxNodes);
  }
  raw.nodes.forEach((n, i) => {
    const where = 'nodes[' + i + ']' + (n && n.id ? ' (' + n.id + ')' : '');
    if (!n || typeof n !== 'object') { problems.push(where + ' 不是对象'); return; }
    if (typeof n.id !== 'string' || !n.id.trim()) problems.push(where + ' 缺 id');
    if (typeof n.prompt !== 'string' || !n.prompt.trim()) problems.push(where + ' 缺 prompt');
    if (n.kind === 'shell') {
      if (typeof n.command !== 'string' || !n.command.trim()) problems.push(where + ' 是 shell 节点但缺 command');
      else {
        try {
          checkShellCommand(n.command.trim(), {});
        } catch (err) {
          problems.push(where + ' shell 命令未通过安检: ' + (err && err.message ? err.message : String(err)));
        }
      }
      if (n.prompt != null && typeof n.prompt !== 'string') problems.push(where + ' 的 prompt 必须是字符串');
    } else if (typeof n.model !== 'string' || !n.model.trim()) problems.push(where + ' 缺 model');
    if (n.kind != null && n.kind !== 'text' && n.kind !== 'agent' && n.kind !== 'shell') problems.push(where + ' 的 kind 只能是 text/agent/shell');
    if (n.deps != null && !Array.isArray(n.deps)) problems.push(where + ' 的 deps 必须是数组');
    if (poolSet && n.kind !== 'shell' && typeof n.model === 'string' && n.model.trim() && !poolSet.has(n.model.trim())) {
      problems.push(where + ' 用的模型不在可用池里: ' + n.model);
    }
  });
  if (problems.length > 0) {
    throw new PlanError('plan validation failed:\n- ' + problems.join('\n- '), { problems });
  }

  let dag;
  try {
    dag = normalizeDag({ task: raw.task, nodes: raw.nodes });
  } catch (err) {
    throw new PlanError('plan is structurally invalid: ' + err.message);
  }
  try {
    topoLayers(dag.nodes);
  } catch (err) {
    throw new PlanError(err.message);
  }
  return dag;
}

/** 单次调用按 7s 估（含大上下文），只用于给用户一个时间量级。 */
export const LATENCY_PER_CALL_MS = 7000;

export function estimatePlan(dag) {
  const calls = estimateCalls(dag);
  const dagLayers = topoLayers(dag.nodes);
  const layers = dagLayers.length;
  const minutes = Math.max(0.3, (calls * LATENCY_PER_CALL_MS) / 60000);
  const maxLayer = dagLayers.reduce((acc, l) => Math.max(acc, l.length), 1);
  return {
    nodes: dag.nodes.length,
    calls,
    callLimit: Math.ceil(calls * LIMITS.budgetSlack),
    layers,
    minutes: Math.round(minutes * 10) / 10,
    wallGuessSec: Math.max(8, Math.ceil((layers * LATENCY_PER_CALL_MS) / 1000)),
    maxLayer,
  };
}

/** 渲染确认表：用户批准前看到的就是这张（Q11=C）。 */
export function renderPlanTable(dag, estimate, poolInfo) {
  const lines = [];
  lines.push('## 计划：' + (dag.task || '(未命名任务)'));
  lines.push('');
  lines.push('| 层 | 节点 | 模型 | 依赖 | 用途 |');
  lines.push('|---|---|---|---|---|');
  const layers = topoLayers(dag.nodes);
  const nodeById = new Map(dag.nodes.map((node) => [node.id, node]));
  layers.forEach((layer, li) => {
    for (const id of layer) {
      const n = nodeById.get(id);
      const isShell = n.kind === 'shell';
      const what = isShell ? ('⚠ shell：「' + truncate(n.command, 40) + '」') : (n.label || truncate(n.prompt, 40));
      lines.push('| ' + (li + 1) + ' | ' + id + ' | ' + (isShell ? '(shell)' : n.model) + ' | ' + (n.deps.length ? n.deps.join(', ') : '—') + ' | ' + what + ' |');
    }
  });
  lines.push('');
  lines.push(
    '预计 **' + estimate.calls + ' 次调用**（硬上限 ' + estimate.callLimit + ' 次，超出即停）；' +
    estimate.nodes + ' 个节点 / ' + estimate.layers + ' 层；乐观墙钟约 ' + estimate.wallGuessSec + 's，最坏约 ' + Math.ceil(estimate.minutes * 60) + 's。',
  );
  if (poolInfo) {
    const size = Array.isArray(poolInfo.pool) ? poolInfo.pool.length : (poolInfo.total == null ? '?' : poolInfo.total);
    lines.push('模型池：' + size + ' 个可用（来源 ' + poolInfo.source + (poolInfo.degraded ? '，降级：' + String(poolInfo.degraded) : '') + '）。');
  }
  lines.push('');
  lines.push('回复「开跑」执行；要改就直说哪一层哪个节点。');
  return lines.join('\n');
}

function truncate(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}
