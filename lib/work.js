/**
 * dsh-dag-fanout / work.js
 *
 * dag_work 并行分工流水线的纯函数层（不依赖 ctx，可在 Node 里直接单测）。
 *
 * 三段式：
 *   Stage 1 总控拆解与定契约（旗舰模型）：把大目标拆成 N 个互不重叠的子任务，
 *           每个子任务给出写入路径白名单 + 严格 outputContract（checks）。
 *   Stage 2 异构梯队并发执行（轻量模型）：每个 Worker 只拿「全局接口契约 + 自己的子任务」，
 *           契约校验失败重试 1 次仍不达标才升级到旗舰模型兜底。
 *   Stage 3 增量合并与验收（旗舰模型）：代码层复核全部契约 + 检测文件覆盖冲突，
 *           再由旗舰模型产出集成验收报告。
 */

import { normalizeRelativePath, resolveInSandbox } from './fsutil.js';
import { inspectCommandArgv } from './allowlist.js';

const NL = String.fromCharCode(10);
const FENCE = String.fromCharCode(96).repeat(3);

export const DEFAULT_MAX_SUBTASKS = 6;
export const MAX_SUBTASKS_CAP = 12;
export const DEFAULT_MAX_TOTAL_TOKENS = 120000;
export const WARN_RATIO = 0.85;

/** 与 dsh-team-hardening/contract.js 的 runChecks 对齐的 5 类检查。 */
export const ALLOWED_CHECK_KINDS = [
  'file_exists',
  'file_nonempty',
  'json_schema',
  'regex_content',
  'cmd_exitcode',
];

/* ------------------------------ 模型分层 ------------------------------ */

const LIGHT_MARKERS = ['flash', 'lite', 'turbo', 'mini', 'small', 'air', 'fast'];

/** 把模型名按「快而便宜 / 强而贵」粗分两层：只用于成本分流，不用于能力断言。 */
export function classifyTier(model) {
  const s = String(model == null ? '' : model).toLowerCase();
  if (s === '') return 'light';
  for (const m of LIGHT_MARKERS) if (s.indexOf(m) >= 0) return 'light';
  return 'flagship';
}

function firstSeparator(s) {
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '-' || c === '_') return i;
  }
  return -1;
}

/**
 * 取模型家族，同一家族不重复上场。
 * 只取最后一段（模型名本体）再截到首个 -/_：'awe/trae-cn/glm-5.4' → 'glm'，
 * 'trae-cn/deepseek-v4.1-flash' → 'deepseek'。这样网关前缀与厂商目录都不参与家族判定。
 */
export function familyOf(model) {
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
 * 选 Stage1/Stage3 的旗舰模型与 Stage2 的轻量梯队（家族分散优先）。
 * 返回 { flagship, lights }。
 */
export function pickWorkModels(pool, opts) {
  const o = opts || {};
  const list = Array.isArray(pool)
    ? pool.filter((m) => typeof m === 'string' && m.trim() !== '').map((m) => m.trim())
    : [];
  if (list.length === 0) throw new Error('模型池为空：dag_work 需要至少 1 个可用模型');
  const wantLights = Math.max(1, Math.min(4, Math.round(Number(o.lights) || 2)));

  const lightPool = list.filter((m) => classifyTier(m) === 'light');
  const flagshipPool = list.filter((m) => classifyTier(m) === 'flagship');

  const asked = o.flagship ? String(o.flagship).trim() : '';
  const flagship = asked && list.includes(asked) ? asked : (flagshipPool[0] || list[0]);

  const picked = [];
  const usedFam = new Set([familyOf(flagship)]);
  const used = new Set([flagship]);

  for (const m of lightPool) {
    if (picked.length >= wantLights) break;
    if (used.has(m) || usedFam.has(familyOf(m))) continue;
    picked.push(m);
    used.add(m);
    usedFam.add(familyOf(m));
  }
  for (const m of lightPool) {
    if (picked.length >= wantLights) break;
    if (used.has(m)) continue;
    picked.push(m);
    used.add(m);
  }
  for (const m of list) {
    if (picked.length >= wantLights) break;
    if (used.has(m)) continue;
    picked.push(m);
    used.add(m);
  }
  return { flagship, lights: picked };
}

/** 子任务 i 用哪个模型（轻量梯队轮转；升级时换成旗舰）。 */
export function workerModelFor(lights, index, flagship) {
  const arr = Array.isArray(lights) ? lights.filter(Boolean) : [];
  if (arr.length === 0) return flagship;
  return arr[Math.abs(index) % arr.length];
}

/* ------------------------------ token 计量 ------------------------------ */

/** 兼容 OpenAI 原生 usage（prompt_tokens/…）与 DSH TokenUsage（inputTokens/…）。 */
export function usageTotal(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const direct = Number(usage.total_tokens !== undefined ? usage.total_tokens : usage.totalTokens);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const prompt = Number(usage.prompt_tokens !== undefined ? usage.prompt_tokens : usage.inputTokens);
  const completion = Number(usage.completion_tokens !== undefined ? usage.completion_tokens : usage.outputTokens);
  const cacheRead = Number(usage.cacheReadTokens !== undefined ? usage.cacheReadTokens : 0);
  const cacheWrite = Number(usage.cacheWriteTokens !== undefined ? usage.cacheWriteTokens : 0);
  const sum = (Number.isFinite(prompt) ? prompt : 0) + (Number.isFinite(completion) ? completion : 0)
    + (Number.isFinite(cacheRead) ? cacheRead : 0) + (Number.isFinite(cacheWrite) ? cacheWrite : 0);
  return sum > 0 ? sum : 0;
}

/**
 * 硬成本熔断器：默认上限 120000 token；85% 预警，100% 熔断。
 * 熔断只拒绝「再发起新的调用」，已完成的子任务产物一律保留。
 */
export function createBudget(opts) {
  const o = opts || {};
  const asked = Number(o.maxTotalTokens);
  const limit = Number.isFinite(asked) && asked > 0 ? Math.round(asked) : DEFAULT_MAX_TOTAL_TOKENS;
  const state = { limit, used: 0, calls: 0 };

  const snapshot = () => {
    const ratio = state.limit > 0 ? state.used / state.limit : 0;
    return {
      used: state.used,
      limit: state.limit,
      ratio,
      warn: ratio >= WARN_RATIO,
      exceeded: ratio >= 1,
      calls: state.calls,
    };
  };

  return {
    limit,
    account(usage) {
      state.used += usageTotal(usage);
      state.calls += 1;
      return snapshot();
    },
    add(n) {
      const v = Number(n);
      if (Number.isFinite(v) && v > 0) state.used += v;
      return snapshot();
    },
    get used() { return state.used; },
    snapshot,
  };
}

/* --------------------------- 契约（outputContract） --------------------------- */

/**
 * 把模型给的 command 归一成 argv 数组。
 *
 * 真实旗舰模型（实测 DeepSeek-V4-Pro）经常写成字符串 "node --test test/a.test.js"，
 * 偶尔写成数组。字符串一律按 shell 规则切词，并拒绝元字符（竖线/分号/重定向/美元/反引号）——
 * 因为执行侧不经过 shell，给了元字符只会静默跑错。
 */
function normalizeCommand(raw) {
  if (Array.isArray(raw)) {
    const argv = raw.map((x) => String(x == null ? '' : x));
    return argv.filter((x) => x !== '');
  }
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const s = raw.trim();
  const argv = [];
  let buf = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const code = ch.charCodeAt(0);
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      buf += ch;
      has = true;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue; }
    if (code === 32 || code === 9 || code === 10) {
      if (has) { argv.push(buf); buf = ''; has = false; }
      continue;
    }
    if (code === 124 || code === 59 || code === 38 || code === 62 || code === 60 || code === 36 || code === 96) {
      throw new Error('cmd_exitcode 的 command 不能含 shell 元字符（竖线/分号/与号/重定向/美元/反引号），命令不经过 shell，请写成数组或纯 argv 字符串');
    }
    buf += ch;
    has = true;
  }
  if (quote) throw new Error('cmd_exitcode 的 command 引号未闭合');
  if (has) argv.push(buf);
  return argv;
}

/** 把一条子任务的 checks 归一化；缺失时按写入文件自动补 file_exists + file_nonempty。 */
export function normalizeChecks(rawChecks, files) {
  const allow = Array.isArray(files) ? files : [];
  const list = Array.isArray(rawChecks) ? rawChecks : [];
  const out = [];
  for (const c of list) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('契约 check 必须是对象');
    const kind = String(c.kind == null ? '' : c.kind).trim();
    if (!ALLOWED_CHECK_KINDS.includes(kind)) {
      throw new Error('未知契约检查类型：' + (kind || '(空)') + '；允许 ' + ALLOWED_CHECK_KINDS.join('/'));
    }
    if (kind === 'cmd_exitcode') {
      const command = normalizeCommand(c.command);
      if (!command || command.length === 0) throw new Error('cmd_exitcode 需要非空 command 数组');
      // P0-2：契约来自 Stage1 模型的输出，等价于「模型可以指定本机任意程序」。
      // 这里只做「硬规则」安检（元字符 / 路径式 bin / 硬拒绝名单），tier 记进契约；
      // 解释器（tier=exec）是否放行由执行期决定（契约 allowExec 或宿主开关），
      // 规划层无权替人拍板，所以不在这里判死。
      const seen = inspectCommandArgv(command);
      const rec = { kind, command, tier: seen.tier };
      const expect = c.expect_exit !== undefined ? c.expect_exit
        : (c.exit_code !== undefined ? c.exit_code : c.exitCode);
      if (expect !== undefined) rec.expect_exit = Number(expect);
      if (c.timeout_ms !== undefined) rec.timeout_ms = Number(c.timeout_ms);
      out.push(rec);
      continue;
    }
    const rawPath = String(c.path != null ? c.path : (c.target != null ? c.target : c.file) || '').trim();
    if (rawPath === '') throw new Error(kind + ' 需要 path');
    // P1-5：契约里的路径必须是沙盒内的相对路径（拒绝对路径 / .. / NUL）。
    const path = normalizeRelativePath(rawPath, kind + ' 的 path');
    if (allow.length > 0 && !allow.includes(path)) {
      throw new Error('契约检查路径 ' + path + ' 不在该子任务的写权限范围内（' + allow.join(', ') + '）');
    }
    const rec = { kind, path };
    if (kind === 'regex_content') {
      const pattern = String(c.pattern == null ? '' : c.pattern);
      if (pattern === '') throw new Error('regex_content 需要 pattern');
      if (pattern.length > 200) throw new Error('regex_content 的 pattern 超过 200 字符');
      rec.pattern = pattern;
      rec.flags = typeof c.flags === 'string' && c.flags !== '' ? c.flags : 'm';
    }
    if (kind === 'json_schema') {
      if (!c.schema || typeof c.schema !== 'object' || Array.isArray(c.schema)) {
        throw new Error('json_schema 需要 schema 对象');
      }
      rec.schema = c.schema;
    }
    out.push(rec);
  }
  if (out.length === 0) {
    for (const f of allow) out.push({ kind: 'file_exists', path: f });
    for (const f of allow) out.push({ kind: 'file_nonempty', path: f });
  }
  return out;
}

function stringList(v) {
  return (Array.isArray(v) ? v : []).map((x) => String(x == null ? '' : x).trim()).filter((x) => x !== '');
}

/**
 * 归一化 Stage1 的规划输出，并强制「两个并行 Worker 不得写同一文件」。
 * 返回 { globalContract, subtasks }，subtask = { id,title,goal,files,exports,acceptance,contract,writeScope }。
 */
export function normalizeWorkPlan(raw, opts) {
  const o = opts || {};
  const root = o.root ? String(o.root) : '';
  const allowExec = o.allowExec === true;
  const askedMax = Math.round(Number(o.maxSubtasks) || DEFAULT_MAX_SUBTASKS);
  const max = Math.max(1, Math.min(MAX_SUBTASKS_CAP, askedMax));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Stage1 规划输出不是 JSON 对象');
  }
  const list = Array.isArray(raw.subtasks) ? raw.subtasks : null;
  if (!list || list.length === 0) throw new Error('Stage1 规划缺少非空 subtasks 数组');
  if (list.length > max) throw new Error('子任务数 ' + list.length + ' 超过上限 ' + max);
  const globalContract = String(raw.globalContract == null ? '' : raw.globalContract).trim();
  if (globalContract === '') throw new Error('Stage1 规划缺少 globalContract（全局接口契约）');

  const claimed = new Map();
  const subtasks = list.map((it, i) => {
    const id = 'T' + (i + 1);
    if (!it || typeof it !== 'object' || Array.isArray(it)) throw new Error('子任务 ' + id + ' 不是对象');
    const title = String(it.title == null ? '' : it.title).trim();
    if (title === '') throw new Error('子任务 ' + id + ' 缺少 title');
    const goal = String(it.goal !== undefined ? it.goal : (it.description !== undefined ? it.description : '')).trim();
    if (goal === '') throw new Error('子任务 ' + id + ' 缺少 goal');
    const rawFiles = stringList(it.files);
    if (rawFiles.length === 0) throw new Error('子任务 ' + id + ' 缺少 files（允许写入的文件路径）');
    // P1-5：写权限范围只接受沙盒内的相对路径。绝对路径与 .. 穿越在这里就挡掉，
    // 否则「写权限互斥」会被 /etc/passwd 或 ../../x 这类路径绕过。
    const files = [];
    for (const rf of rawFiles) {
      const nf = normalizeRelativePath(rf, '子任务 ' + id + ' 的 files');
      if (root !== '') resolveInSandbox(root, nf, '子任务 ' + id + ' 的 files');
      files.push(nf);
    }
    for (const f of files) {
      if (claimed.has(f)) {
        throw new Error('文件写权限冲突：' + f + ' 同时被 ' + claimed.get(f) + ' 与 ' + id + ' 声明写入');
      }
      claimed.set(f, id);
    }
    const checks = normalizeChecks(it.checks, files);
    return {
      id,
      title,
      goal,
      files,
      exports: stringList(it.exports),
      acceptance: stringList(it.acceptance),
      contract: allowExec ? { root, checks, allowExec: true } : { root, checks },
      writeScope: files.slice(),
    };
  });
  return { globalContract, subtasks };
}

/** Stage3 复核用：找出被多个子任务声明写入的同一文件（正常应为空）。 */
export function detectScopeConflicts(subtasks) {
  const owners = new Map();
  for (const st of (Array.isArray(subtasks) ? subtasks : [])) {
    const scope = Array.isArray(st.writeScope) ? st.writeScope : (Array.isArray(st.files) ? st.files : []);
    for (const f of scope) {
      const key = String(f);
      if (!owners.has(key)) owners.set(key, []);
      owners.get(key).push(st.id || '(未命名)');
    }
  }
  const conflicts = [];
  for (const entry of owners.entries()) {
    if (entry[1].length > 1) conflicts.push({ file: entry[0], owners: entry[1] });
  }
  return conflicts;
}

/* ------------------------------ 解析规划 JSON ------------------------------ */

/**
 * dag_work 专用：**严格**解析 Stage1 输出（P1-5）。
 *
 * 审计意见是「dag_work 模式下移除模糊抠取，要求 trim 后直接 JSON.parse」。
 * 理由是模糊抠取会把「模型写了一段带 JSON 示例的解释」当成规划执行——
 * 那等于用错的数据开跑一整条并行流水线。
 *
 * 所以这里不做任何候选重试：trim 后必须整体是合法 JSON，顶层必须是对象。
 * 宽容版 parsePlanJson 保留给需要容错的调用方（并有既有单测锁定其行为）。
 */
export function parsePlanJsonStrict(text) {
  const s = String(text == null ? '' : text).trim();
  if (s === '') throw new Error('Stage1 输出为空（需要严格 JSON）');
  if (s.indexOf(FENCE) >= 0) {
    throw new Error('Stage1 输出含代码围栏（严格模式不接受）：请只输出一个 JSON 对象，不要围栏与解释');
  }
  let value = null;
  try {
    value = JSON.parse(s);
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    throw new Error('Stage1 输出不是合法 JSON（严格模式）：' + reason);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Stage1 输出的顶层必须是 JSON 对象');
  }
  return value;
}

/** 从模型输出抠 JSON 对象：容忍代码围栏与前后废话（宽容版，dag_work 已改用严格版）。 */
export function parsePlanJson(text) {
  const s = String(text == null ? '' : text).trim();
  if (s === '') return null;
  const candidates = [];
  const fi = s.indexOf(FENCE);
  if (fi >= 0) {
    const after = s.slice(fi + FENCE.length);
    const bodyStart = after.toLowerCase().startsWith('json') ? 4 : 0;
    const inner = after.slice(bodyStart);
    const close = inner.indexOf(FENCE);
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
    } catch (_e) { /* 试下一个候选 */ }
  }
  return null;
}

/* ------------------------------ 三段式提示词 ------------------------------ */

const PLAN_EXAMPLE = {
  globalContract: '（全局接口契约：模块边界、导出符号签名、数据格式、命名约定；下游 Worker 只能依赖这里写下的东西）',
  subtasks: [
    {
      title: '（一句话：这个子任务要交付什么）',
      goal: '（可执行描述：具体做什么、输入是什么、产出什么）',
      files: ['src/a.js'],
      exports: ['export function foo(x) -> string'],
      acceptance: ['（验收断言：怎样算达标）'],
      checks: [
        { kind: 'file_exists', path: 'src/a.js' },
        { kind: 'regex_content', path: 'src/a.js', pattern: 'export function foo' },
      ],
    },
  ],
};

export function buildStage1Messages(input) {
  const i = input || {};
  const task = String(i.task == null ? '' : i.task).trim();
  const maxSubtasks = Math.max(1, Math.min(MAX_SUBTASKS_CAP, Math.round(Number(i.maxSubtasks) || DEFAULT_MAX_SUBTASKS)));
  const system = [
    '你是并行分工流水线的总控。你的唯一职责是把一个较大的目标拆成若干个「可以同时开工、互不写同一个文件」的子任务，并为每个子任务定死验收契约。',
    '硬性要求：',
    '1. 子任务之间不得写同一个文件（写权限互斥）。共享的东西一律写进 globalContract，让下游按契约各自实现。',
    '2. 每个子任务都必须给出 files（允许写入的路径白名单，相对仓库根）与 checks（结算时逐项断言的验收检查）。',
    '3. checks 只允许 5 类：file_exists / file_nonempty / json_schema / regex_content / cmd_exitcode。',
    '4. 子任务数量控制在 2-' + maxSubtasks + ' 个；宁可少而清晰，不要为了凑数拆碎。',
    '5. 只输出一个 JSON 对象，不要输出任何其它文字或代码围栏。',
  ].join(NL);
  const user = [
    '目标：' + task,
    i.hint ? '额外要求：' + String(i.hint) : '',
    '',
    '输出结构（严格遵守）：',
    JSON.stringify(PLAN_EXAMPLE, null, 2),
    '',
    '注意：globalContract 是下游每个 Worker 唯一能看到的共享上下文，必须自包含（写清文件路径、导出符号签名、数据格式），不要写「见上文」这类指代。',
  ].filter((x) => x !== '').join(NL);
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * Stage2 的单 Worker 提示词：只含「全局接口契约 + 当前子任务」，严禁塞历史对话。
 */
export function buildStage2Prompt(input) {
  const i = input || {};
  const st = i.subtask || {};
  const lines = [
    '## 全局接口契约（所有并行 Worker 共享，必须遵守）',
    String(i.globalContract == null ? '' : i.globalContract).trim(),
    '',
    '## 你的子任务 ' + (st.id || 'T?') + '：' + (st.title || ''),
    '目标：' + (st.goal || ''),
    '',
    '允许写入的文件（只能改这些，改动其它文件视为越权）：',
    (Array.isArray(st.files) ? st.files : []).map((f) => '- ' + f).join(NL),
  ];
  const ex = Array.isArray(st.exports) ? st.exports : [];
  if (ex.length > 0) {
    lines.push('', '需要提供的导出符号 / 文件结构：');
    for (const e of ex) lines.push('- ' + e);
  }
  const ac = Array.isArray(st.acceptance) ? st.acceptance : [];
  if (ac.length > 0) {
    lines.push('', '验收要求：');
    for (const a of ac) lines.push('- ' + a);
  }
  lines.push(
    '',
    '## 执行要求',
    '- 直接动手写文件，不要复述契约、不要解释计划。',
    '- 只依赖全局接口契约里写明的接口；契约没写的细节由你自己定，但不要改动契约里已定的签名。',
    '- 完成后用不超过 5 行说明：你写了哪些文件、导出了什么、有没有偏离契约。',
  );
  return lines.join(NL);
}

export function buildStage3Messages(input) {
  const i = input || {};
  const task = String(i.task == null ? '' : i.task).trim();
  const subs = Array.isArray(i.subtasks) ? i.subtasks : [];
  const results = i.results && typeof i.results === 'object' ? i.results : {};
  const system = [
    '你是并行分工流水线的总装验收人。上游 N 个 Worker 已经并行写完各自的文件，契约校验结果见下。',
    '你的职责：检查这些产物合在一起是否真的构成一个可用整体（接口是否对齐、有没有缺失的接线、有没有被覆盖的文件），并给出一份可执行的验收报告。',
    '不要重写 Worker 的产物，不要臆造没看到的文件内容；只报告证据。',
  ].join(NL);
  const rows = subs.map((st) => {
    const r = results[st.id] || {};
    return '- ' + st.id + '「' + st.title + '」files=' + (st.files || []).join(',')
      + ' model=' + (r.model || '—')
      + ' verdict=' + (r.verdict || 'unknown')
      + (r.unmet ? ' unmet=' + r.unmet : '')
      + (r.upgraded ? ' (已升级旗舰兜底)' : '')
      + (r.regression ? ' (复核回归: ' + r.regression + ')' : '')
      + (r.error ? ' error=' + r.error : '');
  });
  const regressions = Array.isArray(i.regressions) ? i.regressions : [];
  const conflicts = Array.isArray(i.conflicts) ? i.conflicts : [];
  const user = [
    '目标：' + task,
    '',
    '## 全局接口契约',
    String(i.globalContract == null ? '' : i.globalContract).trim(),
    '',
    '## 子任务与契约结果',
    rows.join(NL),
    '',
    i.contractDigest ? '## 契约复核明细' + NL + String(i.contractDigest) : '',
    regressions.length > 0
      ? '## 总装契约复核回归（必须如实反映，不得宣称通过）' + NL + regressions.map((x) => '- ' + x.id + '：' + x.detail).join(NL)
      : '',
    conflicts.length > 0
      ? '## 写权限越界与覆盖冲突' + NL + conflicts.map((c) => '- ' + c.file + '（' + (c.owners || []).join(' / ') + '）').join(NL)
      : '',
    i.fileDigest ? '## 磁盘产物摘录' + NL + String(i.fileDigest) : '',
    '',
    '## 输出格式（markdown，四个标题一字不差）',
    '## 集成结论',
    '## 接口对齐检查',
    '## 覆盖冲突与缺失',
    '## 仍需人工处理',
  ].filter((x) => x !== '').join(NL);
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/* ------------------------------ 报告渲染 ------------------------------ */

function cell(v) {
  const s = String(v == null ? '' : v).replace(/[|]/g, '/');
  return s === '' ? '—' : s;
}

/** 渲染 dag_work 的执行报告（落盘 REPORT.md，供 dag_status node:"REPORT" 回查）。 */
export function renderWorkReport(meta) {
  const m = meta || {};
  const subs = Array.isArray(m.subtasks) ? m.subtasks : [];
  const results = m.results && typeof m.results === 'object' ? m.results : {};
  const budget = m.budget || {};
  const lines = [];
  lines.push('# 并行分工流水线 · 执行报告');
  lines.push('');
  lines.push('- 目标：' + String(m.task == null ? '' : m.task));
  if (m.runId) lines.push('- runId：' + m.runId);
  lines.push('- 成本分流：Stage1/Stage3 = ' + String(m.flagship || '—') + '（旗舰）；Stage2 = ' + (Array.isArray(m.lights) && m.lights.length > 0 ? m.lights.join(', ') : '—') + '（轻量梯队）');
  lines.push('- 预算：已用 ' + Number(budget.used || 0) + ' / 上限 ' + Number(budget.limit || 0) + ' token'
    + '（' + (Number(budget.ratio || 0) * 100).toFixed(1) + '%'
    + (budget.exceeded ? '，已熔断' : (budget.warn ? '，已预警' : '')) + '）');
  lines.push('');
  lines.push('## 子任务与契约');
  lines.push('');
  lines.push('| 子任务 | 标题 | 写入文件 | 模型 | 契约 | 状态 | token |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const st of subs) {
    const r = results[st.id] || {};
    const checks = st.contract && Array.isArray(st.contract.checks) ? st.contract.checks.length : 0;
    lines.push('| ' + cell(st.id) + ' | ' + cell(st.title) + ' | ' + cell((st.files || []).join(','))
      + ' | ' + cell(r.model) + ' | ' + checks + ' 条 | ' + cell(r.verdict || r.status)
      + ' | ' + Number(r.tokens || 0) + ' |');
  }
  lines.push('');
  lines.push('## 覆盖冲突检查');
  lines.push('');
  const conflicts = Array.isArray(m.conflicts) ? m.conflicts : [];
  if (conflicts.length === 0) lines.push('- 未发现同一文件被多个子任务声明写入。');
  else for (const c of conflicts) lines.push('- 冲突：' + c.file + '（' + (c.owners || []).join(' / ') + '）');
  const regressions = Array.isArray(m.regressions) ? m.regressions : [];
  if (regressions.length > 0) {
    lines.push('');
    lines.push('## 契约复核回归（总装阶段重跑不通过）');
    lines.push('');
    for (const r of regressions) lines.push('- ' + r.id + '：' + r.detail);
  }
  lines.push('');
  lines.push('## 总装验收（Stage3）');
  lines.push('');
  lines.push(String(m.stage3 == null || m.stage3 === '' ? '（Stage3 未产出验收报告）' : m.stage3));
  if (m.error) {
    lines.push('');
    lines.push('## 失败原因');
    lines.push('');
    lines.push(String(m.error));
  }
  return lines.join(NL) + NL;
}
