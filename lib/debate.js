/**
 * dsh-dag-fanout / debate.js
 *
 * 多模型方案论证会（无裁判版，团队结构 + 多轮收敛）：
 *   提案组 P1..PN  — 每人独立提交完整方案（统一五段模板，不指派视角）。
 *   评审组 C1..CN  — 每人读全部方案，对他人逐一提交结构化点评（引用原话 + 最致命弱点），
 *                     由 outputContract 硬约束：缺 target/quote/weakness 任一条都判未完成并触发 failover。
 *   综合组 S       — 协调者读全部提案与点评，产出 JSON「收敛报告」{converged, reason, report}：
 *                     report 是五段收敛报告（共识/分歧/假设/条件性建议/待拍板），converged 判断是否还有
 *                     实质分歧需要下一轮修订；冗余起草（redundant）+ judge 择优，但不做裁决。
 *   多轮收敛        — 若 S 判定未收敛，则下一轮：每个提案人拿着「上一轮自己的方案 + 别人对自己的点评
 *                     + 上一轮收敛报告」修订出新版，再重新评审、再收敛；最多 rounds 轮（默认 2，上限 5）。
 * 全部发言与中性对比表交给用户，AI 不做任何结论 —— 拍板权在用户。
 *
 * 纯函数模块：不碰文件系统，输入输出皆数据，便于单测。
 */

// 跨模型家族首选单：辩手至少覆盖不同家族，避免同一家族刷屏
const FAMILY_PICKS = ['trae-cn/deepseek-v4.1-flash', 'codebuddy-cn/glm-5.3', 'codebuddy-cn/kimi-k3.1-pro', 'trae-cn/Doubao-Seed-2.0-Code', 'trae-cn/mimo-v2.6-pro', 'trae-cn/minimax-m3.1-flash', 'trae-cn/qwen-3.7-plus', 'loomy/spark-x2.6'];

/** 提案统一模板：标题一字不差，便于横向解析与对比。 */
export const PROPOSAL_SECTIONS = ['核心思路', '实施步骤', '所需资源与成本', '主要风险与局限', '预期效果'];

/** 收敛报告的五个固定小节，便于校验与对比。 */
export const SYNTHESIS_SECTIONS = ['共识', '不可调和分歧', '关键假设', '条件性建议', '待用户拍板'];

/** 团队角色标签（分工）。 */
export const ROLES = { proposal: '提案', critique: '评审', synthesis: '综合' };

/** 收敛轮数缺省与上限。 */
export const DEFAULT_ROUNDS = 2;
export const MAX_ROUNDS = 5;

// 模型家族识别：剥掉网关前缀（vendor/）与渠道前缀（sn-）后取字母主干，
// 把 'trae-cn/deepseek-v4.1-flash' 与 'raccoon/sn-deepseek-v4-1-flash-1017' 归一为 'deepseek'，
// 把 'loomy/qwen3.8-flash' 与 'trae-cn/qwen-3.7-plus' 归一为 'qwen'。
export function modelFamily(model) {
  const s = String(model == null ? '' : model).trim();
  if (s === '') return '';
  const cut = s.lastIndexOf('/');
  let body = (cut >= 0 ? s.slice(cut + 1) : s).toLowerCase();
  body = body.replace(/^sn[-_]+(?=[a-z])/, '');
  let head = body.replace(/[-_].*$/, '');
  const alpha = /^([a-z]{2,})\d/.exec(head);
  if (alpha) head = alpha[1];
  if (head === 'seed') head = 'doubao';
  return head || body || s.toLowerCase();
}

/**
 * 匿名代号：Participant A/B/C…
 * 同一模型在提案组（P 编号）与评审组（C 编号）共用同一个代号，因此按「位置下标」映射即可。
 * 真名只在 REPORT.md 与执行日志里由 renderDebateReport / index.js 恢复。
 */
export function participantAlias(index) {
  const i = Math.max(0, Math.round(Number(index) || 0));
  if (i < 26) return 'Participant ' + String.fromCharCode(65 + i);
  return 'Participant ' + (i + 1);
}

/**
 * 从模型池选 N 个辩手：厂商分散优先（厂商顺序参照 FAMILY_PICKS，再按池序补），
 * 同厂商取池内最优先模型；厂商不够时按池序从剩余模型补齐，绝不重复。
 */
export function pickDebaters(pool, n) {
  const models = Array.isArray(pool) ? pool.filter((m) => typeof m === 'string' && m !== '') : [];
  if (models.length === 0) throw new Error('模型池为空，无法组织论证会');
  const count = Math.max(2, Math.min(5, Math.round(Number(n) || 3)));

  const chosen = [];
  const used = new Set();
  const vendorOrder = [];
  for (const m of FAMILY_PICKS) {
    const v = modelFamily(m);
    if (!vendorOrder.includes(v)) vendorOrder.push(v);
  }
  for (const m of models) {
    const v = modelFamily(m);
    if (!vendorOrder.includes(v)) vendorOrder.push(v);
  }
  for (const v of vendorOrder) {
    if (chosen.length >= count) break;
    const preferred = FAMILY_PICKS.find((m) => modelFamily(m) === v && models.includes(m) && !used.has(m));
    const pick = preferred || models.find((m) => modelFamily(m) === v && !used.has(m));
    if (pick) { chosen.push(pick); used.add(pick); }
  }
  for (const m of models) {
    if (chosen.length >= count) break;
    if (!used.has(m)) { chosen.push(m); used.add(m); }
  }
  if (chosen.length < count) {
    throw new Error('模型池只有 ' + chosen.length + ' 个可用模型，不足 ' + count + ' 个辩手');
  }
  return chosen.slice(0, count);
}

function clip(text, cap) {
  const s = String(text == null ? '' : text);
  return s.length > cap ? s.slice(0, cap) + '\n\n…[原文过长已截断 ' + (s.length - cap) + ' 字]…' : s;
}

function proposalPrompt({ idea, pid, hint }) {
  const lines = [
    '议题：' + idea,
    '',
    '你是论证团队中的方案起草人 ' + pid + '。',
    '请就上述议题提出一份完整、可直接执行的方案。不从任何预设视角出发，按你的真实判断给出你认为最优的取舍，并在方案中显式说明关键取舍。',
  ];
  if (hint) lines.push('额外要求：' + hint);
  lines.push(
    '',
    '输出格式（严格遵守，五个标题一字不差，便于横向对比）：',
    PROPOSAL_SECTIONS.map((s) => '## ' + s).join('\n'),
    '',
    '要求：',
    '- 实施步骤用有序列表（1. 2. 3. …），每步一句话可执行。',
    '- 所需资源与成本写清人力/时间/资金/API 等具体需求，能估算就给量级。',
    '- 主要风险与局限用列表逐条列出，不少于 2 条。',
    '- 不写开场白、不解释你在做什么，直接输出方案。',
  );
  return lines.join('\n');
}

function revisionPrompt({ idea, pid, round, prevProposal, comments, prevSynthesis }) {
  const lines = [
    '议题：' + idea,
    '',
    '你是论证团队中的方案起草人 ' + pid + '（第 ' + round + ' 轮修订）。',
    '下面是你在上一轮提交的方案全文：',
    '',
    clip(prevProposal || '（上一轮未产出方案）', 7000),
    '',
    '其他评审人上一轮对你的方案给出了以下点评：',
  ];
  if (Array.isArray(comments) && comments.length > 0) {
    for (const c of comments) {
      lines.push('- 来自 ' + (c.from || '某评审') + '：' + (c.quote ? '引用「' + c.quote + '」→ ' : '') + (c.weakness || '（无实质点评）'));
    }
  } else {
    lines.push('（没有收到针对你的有效点评）');
  }
  if (prevSynthesis) {
    lines.push('', '上一轮的收敛报告（已经达成共识的部分不要重复争论，聚焦仍未解决的分歧）：', '', clip(prevSynthesis, 5000));
  }
  lines.push(
    '',
    '任务：基于上述点评，修订你的方案，产出最终版。保留站得住的判断，吸收有说服力的批评，明确放弃或反驳不成立的批评。',
    '输出格式（严格遵守，五个标题一字不差）：',
    PROPOSAL_SECTIONS.map((s) => '## ' + s).join('\n'),
    '',
    '要求：',
    '- 实施步骤用有序列表（1. 2. 3. …），每步一句话可执行。',
    '- 主要风险与局限用列表逐条列出，不少于 2 条。',
    '- 不写开场白，直接输出修订后的方案全文。',
  );
  return lines.join('\n');
}

function critiquePrompt({ idea, reviewerId, targetIds, reviewerAlias, targetAliases }) {
  const exampleTarget = (Array.isArray(targetIds) && targetIds[0]) ? targetIds[0] : 'P1';
  const example = JSON.stringify({
    critiques: [
      { target: exampleTarget, quote: '（原样摘抄对方方案里的一句话）', weakness: '（该方案最致命的弱点；若无弱点则写它最有价值的一点）' },
    ],
    stance: '（1-3 句：交锋之后你自己的方案哪些站得住、哪些愿意吸收对方）',
  }, null, 2);
  const lines = [
    '议题：' + idea,
    '',
    '你是论证团队中的评审人 ' + reviewerId + (reviewerAlias ? '（匿名代号 ' + reviewerAlias + '）' : '') + '。下面给出所有方案起草人（' + targetIds.join('、') + '）的方案全文。',
    (Array.isArray(targetAliases) && targetAliases.length === targetIds.length)
      ? '匿名代号对照：' + targetIds.map((id, k) => id + ' = ' + targetAliases[k]).join('；') + '。'
      : '',
    (reviewerAlias || (Array.isArray(targetAliases) && targetAliases.length > 0))
      ? '盲评规则：正文中一律用上述代号指称（如「Participant A 的方案」），不得提及任何模型名、厂商名或版本号——你看不到它们，也不要猜。'
      : '',
    '',
    '任务：逐一评审这些方案（' + targetIds.join('、') + '）。不做修订、不打分、不排序。',
    '',
    '只输出一个 JSON 对象，不要输出任何其它文字、解释或代码围栏。结构如下：',
    example,
    '',
    '要求：',
    '- critiques 数组必须逐条覆盖 ' + targetIds.join('、') + '，一条不多一条不少；target 字段必须原样填写对应提案编号（如 ' + exampleTarget + '），正文 weakness/stance 用匿名代号指称。',
    '- 每条 quote 必须是从对方方案原文中逐字摘抄的一句话（不能自己概括）。',
    '- 每条 weakness 只做实质点评，不许空洞夸奖或空洞批评。',
  ];
  return lines.join('\n');
}

function synthesisPrompt({ idea, pIds, cIds, coordinator, coordinatorAlias, round, prevSynthesis }) {
  const example = JSON.stringify({
    converged: true,
    reason: '（一句话：为什么判定已收敛 / 还有哪些实质分歧需要下一轮）',
    report: '（五段收敛报告全文，见下）',
  }, null, 2);
  const lines = [
    '议题：' + idea,
    '',
    '你是论证团队的协调者（' + (coordinatorAlias || coordinator) + '）。上面给出了全部方案（' + pIds.join('、') + '）与全部评审（' + cIds.join('、') + '）。',
    coordinatorAlias ? '盲评规则：方案与评审的作者对你匿名，一律用 P/C 编号或匿名代号指称，不要猜模型名、厂商名或版本号。' : '',
    (round > 1 && prevSynthesis) ? '上一轮的收敛报告如下（用于判断本轮分歧是否在缩小）：\n\n' + clip(prevSynthesis, 4000) : '',
    '',
    '任务：产出一份「收敛报告」，把争论收敛成可决策的材料，但**不做裁决**（不宣布谁赢、不给总分、不排序）。',
    '',
    '只输出一个 JSON 对象，不要输出任何其它文字或代码围栏。结构如下：',
    example,
    '其中 report 字段是收敛报告的 markdown 全文，必须严格包含以下五个标题（一字不差）：',
    SYNTHESIS_SECTIONS.map((s) => '## ' + s).join('\n'),
    '',
    'converged 判定规则：',
    '- 若剩余的实质分歧已经被上面的「不可调和分歧」与「待用户拍板」完整承接（即模型侧再多辩一轮也无法消解、只能由用户拍板），converged 取 true；',
    '- 若仍有可以通过下一轮修订收敛的实质分歧（比如某方案的缺点尚未被其作者回应或吸收），converged 取 false。',
    '',
    'report 各段要求：',
    '- 共识：多个方案一致同意的点，逐条列出，并注明是哪些方案（如 P1、P3）。',
    '- 不可调和分歧：真正对立、无法同时满足的取舍，逐条写清两边的理由。',
    '- 关键假设：各方案成立所依赖但尚未验证的前提。',
    '- 条件性建议：写清「若目标是 X / 约束是 Y，则哪条路更合适，为什么」，只给条件判断，不给绝对结论。',
    '- 待用户拍板：列出需要用户拍板的关键选择，用一句话说明每个选择的权衡。',
  ];
  return lines.join('\n');
}

/**
 * 构造单轮论证会 DAG（团队结构）：
 *   提案组 P1..PN → 评审组 C1..CN（JSON 契约硬约束）→ 综合组 S（JSON 契约：converged + report，redundant + judge）。
 * round=1 时节点 id 为裸 P1/C1/S；round>1 时加后缀 P1.r2/C1.r2/S.r2，避免跨轮覆盖。
 * prevProposals / prevComments 为数组（长度 n，按辩手位置对齐），round=1 时传 null；prevSynthesis 为上一轮报告。
 * 返回 { dag, pIds, cIds, sId, coordinator }。
 */
export function buildRoundDag({ idea, debaters, hint, coordinator, redundant, round, prevProposals, prevComments, prevSynthesis }) {
  const models = Array.isArray(debaters) ? debaters : [];
  if (models.length < 2) throw new Error('论证会至少需要 2 个辩手模型');
  if (models.length > 5) throw new Error('辩手最多 5 个');
  if (!idea || String(idea).trim() === '') throw new Error('idea 必填');
  const n = models.length;
  const r = Math.max(1, Math.round(Number(round) || 1));
  const sfx = r === 1 ? '' : '.r' + r;
  const pIds = [];
  const cIds = [];
  for (let i = 0; i < n; i += 1) { pIds.push('P' + (i + 1) + sfx); cIds.push('C' + (i + 1) + sfx); }
  const sId = r === 1 ? 'S' : 'S' + sfx;
  const coordinatorModel = (coordinator && models.includes(coordinator)) ? coordinator : models[0];
  const red = Math.max(1, Math.min(4, Number(redundant) || 2));
  const nodes = [];

  for (let i = 0; i < n; i += 1) {
    const pid = pIds[i];
    const barePid = 'P' + (i + 1);
    const prompt = r === 1
      ? proposalPrompt({ idea: String(idea).trim(), pid: barePid, hint: hint ? String(hint) : '' })
      : revisionPrompt({
          idea: String(idea).trim(),
          pid: barePid,
          round: r,
          prevProposal: (Array.isArray(prevProposals) && prevProposals[i]) || '',
          comments: (Array.isArray(prevComments) && Array.isArray(prevComments[i])) ? prevComments[i] : [],
          prevSynthesis: prevSynthesis ? String(prevSynthesis) : '',
        });
    nodes.push({
      id: pid,
      label: ROLES.proposal + pid,
      kind: 'text',
      model: models[i],
      deps: [],
      failoverExclude: models.filter((_, k) => k !== i),
      prompt,
    });
  }

  for (let i = 0; i < n; i += 1) {
    const cid = cIds[i];
    const targetIndices = pIds.map((_, k) => k).filter((k) => k !== i);
    const targetIds = targetIndices.map((k) => pIds[k]);
    const targetAliasesList = targetIndices.map((k) => participantAlias(k));
    const aliasMap = {};
    for (const k of targetIndices) {
      aliasMap[('P' + (k + 1)).toLowerCase()] = pIds[k];
      aliasMap[pIds[k].toLowerCase()] = pIds[k];
      aliasMap[participantAlias(k).toLowerCase()] = pIds[k];
    }
    const critiqueContract = {
      type: 'json',
      required: ['critiques', 'stance'],
      each: { key: 'critiques', required: ['target', 'quote', 'weakness'] },
      expectedTargets: targetIds,
      targetAliases: aliasMap,
    };
    nodes.push({
      id: cid,
      label: ROLES.critique + cid,
      kind: 'text',
      model: models[i],
      deps: pIds.slice(),
      inlineUpstream: true,
      failoverExclude: models.filter((_, k) => k !== i),
      outputContract: critiqueContract,
      prompt: critiquePrompt({
        idea: String(idea).trim(),
        reviewerId: cid,
        targetIds,
        reviewerAlias: participantAlias(i),
        targetAliases: targetAliasesList,
      }),
    });
  }

  const SYNTHESIS_CONTRACT = { type: 'json', required: ['converged', 'reason', 'report'] };
  nodes.push({
    id: sId,
    label: ROLES.synthesis + '·' + sId,
    kind: 'text',
    model: coordinatorModel,
    deps: pIds.concat(cIds),
    inlineUpstream: true,
    redundant: red,
    judge: null,
    outputContract: SYNTHESIS_CONTRACT,
    prompt: synthesisPrompt({
      idea: String(idea).trim(),
      pIds,
      cIds,
      coordinator: coordinatorModel,
      coordinatorAlias: participantAlias(Math.max(0, models.indexOf(coordinatorModel))),
      round: r,
      prevSynthesis: r > 1 && prevSynthesis ? String(prevSynthesis) : null,
    }),
  });

  return { dag: { task: '可行性论证会：' + String(idea).trim(), nodes }, pIds, cIds, sId, coordinator: coordinatorModel };
}

/** 单轮（round=1）DAG 的向后兼容入口。 */
export function buildDebateDag({ idea, debaters, hint, coordinator, redundant }) {
  return buildRoundDag({ idea, debaters, hint, coordinator, redundant, round: 1, prevProposals: null, prevComments: null, prevSynthesis: null });
}

// 反斜杠（避免在字符串里写转义，消除歧义）
const BS = String.fromCharCode(92);

/** 从模型输出抠 JSON 对象：容忍代码围栏与前后废话。 */
function parseJson(text) {
  const s = String(text == null ? '' : text).trim();
  const fence = String.fromCharCode(96).repeat(3);
  const candidates = [];
  const fi = s.indexOf(fence);
  if (fi >= 0) {
    const after = s.slice(fi + fence.length);
    const bodyStart = after.toLowerCase().startsWith('json') ? 4 : 0;
    const inner = after.slice(bodyStart);
    const close = inner.indexOf(fence);
    candidates.push((close >= 0 ? inner.slice(0, close) : inner).trim());
  }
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

/** 解析综合组输出：优先 JSON {converged, reason, report}；否则把整段当纯 markdown 报告（converged=null）。 */
export function parseSynthesis(text) {
  const parsed = parseJson(text);
  if (parsed && typeof parsed.report === 'string' && parsed.report.trim() !== '') {
    return {
      converged: parsed.converged === true ? true : (parsed.converged === false ? false : null),
      reason: String(parsed.reason || '').trim(),
      report: parsed.report,
    };
  }
  return { converged: null, reason: '', report: String(text == null ? '' : text).trim() };
}

/** 抽取「## 标题」章节正文（到下一个 ## 为止）。找不到返回 null。 */
export function extractSection(text, title) {
  const t = String(text || '');
  const marker = '## ' + title;
  const lines = t.split('\n');
  const start = lines.findIndex((l) => l.trim() === marker);
  if (start < 0) return null;
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body.join('\n').trim();
}

/** 章节内的列表条目数（有序/无序都算）。 */
export function countItems(text) {
  if (!text) return 0;
  return String(text).split('\n').filter((l) => /^\s*(\d+[.、)]|[-*+]\s)/.test(l)).length;
}

function firstLine(text, cap) {
  const limit = cap || 60;
  if (!text) return '—';
  const line = String(text).split('\n').map((s) => s.trim()).find(Boolean) || '';
  if (line === '') return '—';
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line;
}

/** 解析评审输出：优先 JSON；兼容旧 markdown 格式（按「### 对 P<k> 的点评」分段）。 */
export function parseCritiques(text) {
  const parsed = parseJson(text);
  if (parsed && Array.isArray(parsed.critiques)) {
    return parsed.critiques
      .filter((c) => c && typeof c === 'object')
      .map((c) => ({
        target: String(c.target || '').trim(),
        quote: String(c.quote || '').trim(),
        weakness: String(c.weakness || '').trim(),
      }))
      .filter((c) => c.target);
  }
  const t = String(text || '');
  const re = /^###\s*对\s*(P\d+)\s*的点评\s*$/gm;
  const marks = [];
  let m;
  while ((m = re.exec(t))) {
    marks.push({ to: m[1], bodyStart: m.index + m[0].length, matchStart: m.index });
  }
  const headRe = /^#{1,6}\s/m;
  const out = [];
  for (let i = 0; i < marks.length; i += 1) {
    const stop = i + 1 < marks.length ? marks[i + 1].matchStart : t.length;
    const body = t.slice(marks[i].bodyStart, stop);
    const hm = headRe.exec(body);
    const cut = hm ? body.slice(0, hm.index) : body;
    out.push({ to: marks[i].to, text: cut.trim(), quote: '', weakness: '' });
  }
  return out.map((o) => ({ target: o.to, quote: '', weakness: o.text }));
}

function esc(s) {
  return String(s == null ? '' : s).split('|').join(BS + '|');
}

/** 把评审返回的 target（如 P1 / P1.r2 / Participant A）归一到本轮真实提案编号 pIds。 */
export function normalizeCritiqueTarget(rawTarget, pIds) {
  const t = String(rawTarget == null ? '' : rawTarget).trim();
  const list = Array.isArray(pIds) ? pIds : [];
  if (t === '' || list.length === 0) return t;
  if (list.includes(t)) return t;
  const pMatch = /^P(\d+)(?:\.r\d+)?$/i.exec(t);
  if (pMatch) {
    const idx = Number(pMatch[1]) - 1;
    if (idx >= 0 && idx < list.length) return list[idx];
  }
  const aMatch = /^Participant\s+([A-Z]|\d+)$/i.exec(t);
  if (aMatch) {
    const tok = aMatch[1].toUpperCase();
    const idx = /^[A-Z]$/.test(tok) ? (tok.charCodeAt(0) - 65) : (Number(tok) - 1);
    if (idx >= 0 && idx < list.length) return list[idx];
  }
  return t;
}

/** 校验评审里摘抄的 quote 是否真的出现在目标方案原文里（忽略空白差异）。 */
function quotePresent(proposalText, quote) {
  if (!quote) return false;
  const p = String(proposalText || '').replace(/\s+/g, '');
  const q = String(quote).replace(/\s+/g, '');
  return q.length > 0 && p.includes(q);
}

/** 把单轮某方案收到的点评拼进报告。 */
function renderCommentsBlock(lines, pid, env, comments) {
  const got = comments || [];
  lines.push('#### ' + pid + ' 收到的点评（' + got.length + ' 条）');
  lines.push('');
  if (got.length === 0) { lines.push('（无）'); return; }
  for (const c of got) {
    const verified = quotePresent(env && env.output, c.quote);
    lines.push('**来自 ' + c.from + '**');
    lines.push('');
    if (c.quote) lines.push('> ' + c.quote + (verified ? '' : '  ⚠️（未在原方案原文中找到此句，疑似未引用原话）'));
    lines.push('');
    lines.push(c.weakness || '（无实质点评）');
    lines.push('');
  }
}

/**
 * 汇总报告：团队结构说明 → 逐轮（提案卡片 + 点评 + 收敛报告）→ 中性对比表（最终一轮）。
 * 零倾向性：对比表只填从原文提取的客观字段，提取失败显示 —。
 * opts = { idea, allRoundMeta? }；allRoundMeta 形如 [{ round, pIds, cIds, sId, syn }]。
 */
export function renderDebateReport(outputs, debaters, opts) {
  const o = opts || {};
  const idea = o.idea || '';
  const n = debaters.length;
  const lines = [];

  const roundList = [];
  if (o.allRoundMeta && Array.isArray(o.allRoundMeta) && o.allRoundMeta.length > 0) {
    roundList.push(...o.allRoundMeta);
  } else {
    roundList.push({
      round: 1,
      pIds: Array.from({ length: n }, (_, i) => 'P' + (i + 1)),
      cIds: Array.from({ length: n }, (_, i) => 'C' + (i + 1)),
      sId: 'S',
      syn: parseSynthesis((outputs.S && outputs.S.output) || ''),
      status: 'done',
    });
  }
  const rounds = roundList.length;

  lines.push('# 可行性论证会 · 方案汇总');
  lines.push('');
  lines.push('> 议题：' + idea);
  lines.push('');
  lines.push('> 团队结构：提案组（' + n + ' 人）→ 评审组（' + n + ' 人，结构化点评）→ 综合组（协调者收敛）。' + (rounds > 1 ? '本次进行了 ' + rounds + ' 轮收敛。' : ''));
  lines.push('> 本报告不含任何 AI 倾向性结论；对比表仅汇总各方案原文的客观字段。裁决留白，由你拍板。');
  lines.push('');

  for (const rm of roundList) {
    const r = rm.round;
    const pIds = rm.pIds || [];
    const cIds = rm.cIds || [];
    const sId = rm.sId || 'S';
    if (rounds > 1) {
      lines.push('---');
      lines.push('');
      lines.push('## 第 ' + r + ' 轮' + (r === 1 ? '（初稿）' : '（修订稿）'));
      lines.push('');
    }
    const comments = {};
    for (const cid of cIds) {
      const env = outputs[cid];
      if (!env || env.status !== 'ok') continue;
      const from = cid + '（' + (env.model || '') + '）';
      for (const c of parseCritiques(env.output || '')) {
        const target = normalizeCritiqueTarget(c.target, pIds);
        (comments[target] = comments[target] || []).push({ from, ...c, target });
      }
    }
    for (let i = 0; i < pIds.length; i += 1) {
      const pid = pIds[i];
      const env = outputs[pid];
      lines.push('### 方案 ' + pid + ' — ' + (env && env.model ? env.model : debaters[i]));
      lines.push('');
      lines.push(env && env.status === 'ok' ? (env.output || '(空)') : '⚠️ 该辩手未能产出方案：' + (env && env.error ? env.error : '无输出'));
      lines.push('');
      renderCommentsBlock(lines, pid, env, comments[pid]);
      lines.push('');
    }
    lines.push('### ' + (rounds > 1 ? '第 ' + r + ' 轮' : '') + '收敛报告（协调者）');
    lines.push('');
    const syn = rm.syn || parseSynthesis((outputs[sId] && outputs[sId].output) || '');
    if (syn.report) {
      lines.push(syn.report);
      if (syn.converged === true) lines.push('', '> ✅ 本轮判定：已收敛' + (syn.reason ? '（' + syn.reason + '）' : ''));
      else if (syn.converged === false) lines.push('', '> 🔁 本轮判定：未收敛，进入下一轮' + (syn.reason ? '（' + syn.reason + '）' : ''));
    } else {
      const sEnv = outputs[sId];
      lines.push('⚠️ 综合组未能产出收敛报告：' + (sEnv && sEnv.error ? sEnv.error : '无输出'));
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('## 中性对比表（最终一轮方案）');
  lines.push('');
  const last = roundList[roundList.length - 1];
  const lastP = (last && last.pIds) || Array.from({ length: n }, (_, i) => 'P' + (i + 1));
  lines.push('| 方案 | 提出模型 | 实施步骤数 | 风险条数 | 资源要点 |');
  lines.push('|---|---|---|---|---|');
  for (let i = 0; i < lastP.length; i += 1) {
    const pid = lastP[i];
    const env = outputs[pid];
    const text = env && env.status === 'ok' ? (env.output || '') : '';
    const steps = countItems(extractSection(text, '实施步骤'));
    const risks = countItems(extractSection(text, '主要风险与局限'));
    const res = firstLine(extractSection(text, '所需资源与成本'));
    lines.push('| ' + pid + ' | ' + esc(env && env.model ? env.model : debaters[i]) + ' | ' + (steps > 0 ? steps : '—') + ' | ' + (risks > 0 ? risks : '—') + ' | ' + esc(res) + ' |');
  }
  lines.push('');
  lines.push('（步骤数/风险条数 = 对应章节内列表条目数；资源要点 = 资源章节第一行截断。提取失败显示 —。）');
  return lines.join('\n');
}
