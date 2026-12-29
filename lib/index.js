/**
 * dsh-dag-fanout — host 半：dag_plan / dag_run / dag_status 三个工具，外加面板的只读数据路由。
 *
 * 设计约束（与用户拍板一致）：
 *  - 产出只落 ~/.dsh/dag-runs/<runId>/（Q27=B），插件本身不持有任何运行状态（Q14=A）。
 *  - 规划失败严格报错并回喂重试 1 次，不宽松降级（Q23=A）。
 *  - 预算超预估 50% 由引擎自动停（Q13=C），这里只把状态透出来。
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { atomicWriteJson, readJsonOrNull } from './fsutil.js';
import { withLock } from './mutex.js';
import { join, resolve as resolvePath } from 'node:path';
/* 任务3：dsh-tools 改为可选动态导入——干净 clone（无 node_modules / 无宿主环境）
 * 时模块加载不炸。宿主内可导入则用真 defineTool（带 schema 校验）；
 * 缺席时退恒等兜底（注册器只收对象，schema 校验交给宿主）。ESM 顶层 await 合法。 */
let defineTool;
try {
  const dshTools = await import('@deepseek-ai/dsh-tools');
  defineTool = dshTools.defineTool;
} catch {
  defineTool = (t) => t;
}

import { createGateway } from './gateway.js';
import { unquote, parseCordisConfig, parseCredentialsYaml, pickGateway } from './credentials.js';
import { resolvePool, defaultModel, MODEL_PREFERENCE, DEFAULT_TTL_MS } from './pool.js';
import { pickDebaters, renderDebateReport, MAX_ROUNDS, DEFAULT_ROUNDS } from './debate.js';
import { buildPlannerMessages, extractJson, validatePlan, estimatePlan, renderPlanTable } from './planner.js';
import { runDag, renderSummary } from './engine.js';
import { runDebateRounds } from './debaterun.js';
import {
  defaultRunsRoot, dshHome, runPaths, readManifestOrNull, readJob, readAllNodeOutputs, listRuns, newRunId, safeId,
  writeReport, readReport, writeManifest, updateManifest, writeNodeOutput,
} from './store.js';
import {
  pickWorkModels, createBudget, renderWorkReport, usageTotal,
  DEFAULT_MAX_SUBTASKS, MAX_SUBTASKS_CAP, DEFAULT_MAX_TOTAL_TOKENS, WARN_RATIO,
} from './work.js';
import { runWork } from './workrun.js';
import { loadChecker } from './checks.js';

export const name = 'dag-fanout';
/** 只硬依赖 tools；webServer / connection / credentials 用 reflect 取，缺席时降级而不是让插件起不来。 */
export const inject = { tools: null };

const DEFAULT_BASE_URL = 'http://127.0.0.1:8790/v1';
const PLANNER_TIMEOUT_MS = 180000;
const MAX_NODES_CAP = 20;

/* ------------------------------ 小工具 ------------------------------ */

function dataRoot() {
  return join(dshHome(), '.dsh', 'dag-fanout');
}

function poolCachePath() {
  return join(dataRoot(), 'pool.json');
}

function plansDir() {
  return join(dataRoot(), 'plans');
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function describeError(err) {
  if (err == null) return 'unknown error';
  const code = err.code ? '[' + err.code + '] ' : '';
  return code + (err.message || String(err));
}

/**
 * 后台任务状态落盘 job.json（两段式 start/poll 的进程外状态）。
 *
 * P1-3（并发状态覆盖）：job.json 有两个写入者——dag_run 启动时写 running、
 * 后台 runDag 收尾时写终态。两者若交错「读-改-写」，先到的状态会被后到的旧快照覆盖，
 * 于是面板永远显示 running。这里做两件事：
 *   1. 按 job 路径加进程内互斥锁（withLock），同一 job.json 的写入严格串行；
 *   2. 走 atomicWriteJson（唯一临时名 + rename），不会留下半截文件。
 */
async function writeJob(paths, payload) {
  await mkdir(paths.runDir, { recursive: true });
  await withLock('job:' + paths.job, async () => {
    const prev = await readJsonOrNull(paths.job);
    const next = { ...(prev && typeof prev === 'object' ? prev : {}), ...payload, updatedAt: new Date().toISOString() };
    await atomicWriteJson(paths.job, next);
  });
}

/** 服务取用：优先 reflect.get（不需要 inject），再退回注入值。 */
function service(ctx, n) {
  try {
    const got = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(n, false) : undefined;
    if (got !== undefined) return got;
  } catch { /* 继续用注入值 */ }
  try { return ctx[n]; } catch { return undefined; }
}

/* --------------------------- 网关与凭据解析 --------------------------- */

function configText() {
  const candidates = [];
  if (process.env.DSH_DAG_CONFIG) candidates.push(process.env.DSH_DAG_CONFIG);
  candidates.push(join(dshHome(), '.dsh', 'profiles', 'web', 'cordis.patch.yml'));
  candidates.push(join(dshHome(), '.dsh', 'cordis.yml'));
  for (const p of candidates) {
    try { return readFileSync(p, 'utf8'); } catch { /* 下一个 */ }
  }
  return '';
}

/* 网关/凭据解析统一交给 credentials.js（parseCordisConfig / parseCredentialsYaml / pickGateway）。 */

async function readCredential(ctx, ref) {
  const credentials = service(ctx, 'credentials');
  if (!credentials || typeof credentials.resolve !== 'function') return '';
  try {
    const got = await credentials.resolve(ref);
    const value = got && got.value != null ? String(got.value) : '';
    return value.trim();
  } catch { return ''; }
}

function readCredentialsFile(ref) {
  try {
    const text = readFileSync(join(dshHome(), '.dsh', '.credentials.yaml'), 'utf8');
    const all = parseCredentialsYaml(text);
    return all[ref] || '';
  } catch { return ''; }
}

async function resolveGateway(ctx) {
  const entries = parseCordisConfig(configText());
  let baseURL = unquote(process.env.DSH_DAG_BASE_URL || '');
  let apiKeyEnv = '';
  let configApiKey = '';
  if (baseURL === '') {
    const chosen = pickGateway(entries);
    if (chosen) {
      baseURL = chosen.baseURL;
      apiKeyEnv = chosen.apiKeyEnv;
      configApiKey = chosen.apiKey || '';
    }
  }
  if (baseURL === '') baseURL = DEFAULT_BASE_URL;

  let apiKey = unquote(process.env.DSH_DAG_API_KEY || '');
  if (apiKey === '') {
    const refs = [];
    if (apiKeyEnv !== '') refs.push(apiKeyEnv);
    refs.push('BENDI_API_KEY', 'AWE_API_KEY', 'DEEPSEEK_API_KEY');
    for (const ref of refs) {
      const value = await readCredential(ctx, ref);
      if (value !== '') { apiKey = value; break; }
    }
  }
  if (apiKey === '') {
    for (const ref of [apiKeyEnv, 'BENDI_API_KEY', 'AWE_API_KEY', 'DEEPSEEK_API_KEY']) {
      if (!ref) continue;
      const value = readCredentialsFile(ref);
      if (value !== '') { apiKey = value; break; }
    }
  }
  if (apiKey === '' && configApiKey !== '') apiKey = configApiKey;
  if (apiKey === '') throw new Error('找不到网关凭据：请在 ~/.dsh/.credentials.yaml 配 BENDI_API_KEY / AWE_API_KEY，或设 DSH_DAG_API_KEY');
  return createGateway({ baseURL, apiKey });
}

/* ------------------------------ 模型池 ------------------------------ */

async function loadPool(gateway, { refresh = false, onProgress } = {}) {
  return resolvePool({ gateway, cachePath: poolCachePath(), ttlMs: DEFAULT_TTL_MS, force: refresh === true, onProgress });
}

function pickPlannerModel(pool) {
  for (const m of MODEL_PREFERENCE) if (pool.includes(m)) return m;
  return defaultModel(pool);
}

/* ------------------------------ 规划 ------------------------------ */

async function makePlan(ctx, { task, hint, maxNodes, plannerModel, refreshPool, onProgress }) {
  const gateway = await resolveGateway(ctx);
  const poolInfo = await loadPool(gateway, { refresh: refreshPool, onProgress });
  const pool = poolInfo.pool || [];
  if (pool.length === 0) throw new Error('模型池为空：网关 /v1/models 没给出可用模型，且内置清单也不可用');
  const limit = clampInt(maxNodes, 1, MAX_NODES_CAP, 8);
  const model = plannerModel && pool.includes(plannerModel) ? plannerModel : pickPlannerModel(pool);

  let dag = null;
  let lastError = '';
  let plannerRaw = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const messages = buildPlannerMessages({ task, pool, maxNodes: limit, hint });
    if (attempt > 0 && lastError !== '') {
      messages.push({ role: 'user', content: '上一次输出没有通过校验：' + lastError + '\n请重新输出完整 JSON，不要解释。' });
    }
    const res = await gateway.complete({ model, messages, timeoutMs: PLANNER_TIMEOUT_MS, temperature: 0.2 });
    plannerRaw = res.text || '';
    try {
      dag = validatePlan(extractJson(plannerRaw), { pool, maxNodes: limit });
      break;
    } catch (err) {
      lastError = describeError(err);
      if (attempt === 1) {
        throw new Error('规划失败（已回喂重试 1 次）：' + lastError + '\n--- 规划模型原始输出 ---\n' + plannerRaw.slice(0, 4000));
      }
    }
  }
  if (dag == null) throw new Error('规划失败：未能得到可用的 DAG');
  if (dag.task == null || dag.task === '') dag.task = task;
  const estimate = estimatePlan(dag);
  const table = renderPlanTable(dag, estimate, { pool, source: poolInfo.source, total: poolInfo.total, degraded: poolInfo.degraded });
  return { gateway, poolInfo, pool, dag, estimate, table, plannerModel: model };
}

async function savePlan(plan) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = Math.random().toString(36).slice(2, 6);
  const file = join(plansDir(), 'plan-' + stamp + '-' + rand + '.json');
  await mkdir(plansDir(), { recursive: true });
  const payload = {
    version: 1,
    createdAt: new Date().toISOString(),
    task: plan.dag.task || null,
    plannerModel: plan.plannerModel,
    poolSource: plan.poolInfo ? plan.poolInfo.source : null,
    pool: plan.pool,
    estimate: plan.estimate,
    dag: plan.dag,
  };
  await atomicWriteJson(file, payload);
  return file;
}

async function readManifestWithJobFallback(runsRoot, runId) {
  const manifest = await readManifestOrNull(runsRoot, runId).catch(() => null);
  if (manifest) return manifest;
  const job = await readJob(runsRoot, runId).catch(() => null);
  if (!job || typeof job !== 'object') return null;
  return {
    runId,
    status: job.status || null,
    task: job.task || null,
    createdAt: job.startedAt || null,
    error: job.error || null,
    durationMs: job.durationMs != null ? job.durationMs : null,
    dag: Array.isArray(job.nodes) ? { nodes: job.nodes.map((id) => ({ id })) } : null,
  };
}

/* ------------------------------ 状态渲染 ------------------------------ */

function nodeRows(manifest, outputs) {
  // dag_work 的运行没有 dag.nodes，只有 subtaskList：同样出一张状态表，别让面板/状态查询空着。
  if (manifest && manifest.kind === 'work' && Array.isArray(manifest.subtaskList)) {
    return manifest.subtaskList.map((st) => {
      const out = outputs[st.id] || null;
      return {
        id: st.id,
        label: st.title || null,
        model: (out && out.model) || st.model || null,
        deps: [],
        status: out ? out.status : (manifest.status === 'running' ? 'pending' : 'pending'),
        tokens: out && out.tokens != null ? out.tokens : null,
        elapsedMs: out && typeof out.elapsed === 'number' ? out.elapsed : null,
        error: out && out.error ? String(out.error) : null,
      };
    });
  }
  const dagNodes = manifest && manifest.dag && Array.isArray(manifest.dag.nodes) ? manifest.dag.nodes : [];
  const rows = [];
  for (const n of dagNodes) {
    const out = outputs[n.id] || null;
    rows.push({
      id: n.id,
      label: n.label || null,
      model: n.model || null,
      deps: Array.isArray(n.deps) ? n.deps : [],
      status: out ? out.status : (manifest && manifest.status === 'running' ? 'pending' : 'pending'),
      tokens: out && out.tokens != null ? out.tokens : null,
      elapsedMs: out && typeof out.elapsed === 'number' ? out.elapsed : null,
      error: out && out.error ? String(out.error) : null,
    });
  }
  return rows;
}

function renderStatusTable(manifest, rows) {
  const icon = (s) => (s === 'ok' ? '✅' : s === 'running' ? '🟡' : s === 'failed' ? '❌' : '⬜');
  const lines = [];
  lines.push('# ' + (manifest && manifest.runId ? manifest.runId : '(unknown run)'));
  if (manifest && manifest.task) lines.push('', '> ' + manifest.task);
  lines.push('', '| 节点 | 状态 | 模型 | tokens | 耗时 |', '|---|---|---|---|---|');
  for (const r of rows) {
    const tok = r.tokens == null ? '—' : String(r.tokens);
    const el = r.elapsedMs == null ? '—' : (r.elapsedMs / 1000).toFixed(1) + 's';
    lines.push('| ' + r.id + (r.label ? '（' + r.label + '）' : '') + ' | ' + icon(r.status) + ' ' + r.status + ' | ' + (r.model || '—') + ' | ' + tok + ' | ' + el + ' |');
  }
  if (manifest) {
    lines.push('');
    lines.push('状态：' + (manifest.status || '?') + '；创建 ' + (manifest.createdAt || '?') + (manifest.durationMs ? '；墙钟 ' + (manifest.durationMs / 1000).toFixed(1) + 's' : ''));
  }
  return lines.join('\n');
}

/* ------------------------------ dag_work 宿主适配 ------------------------------ */

/** 宿主 worker 路由的默认 provider（模型池里的池名不带 provider 前缀）。 */
const HOST_DEFAULT_PROVIDER = 'awe';

function llmProviderIds(ctx) {
  const llm = service(ctx, 'llm');
  if (!llm || typeof llm.listProviders !== 'function') return [];
  try {
    const list = llm.listProviders();
    return Array.isArray(list) ? list.map((p) => String(p && p.id ? p.id : p)) : [];
  } catch { return []; }
}

/**
 * 池内模型名 → spawn_worker 需要的 { provider, model }。
 * 池里写的是 trae-cn/glm-5.4 这种（无 provider 段），宿主路由是 awe/trae-cn/glm-5.4；
 * 首段若已经是已注册 provider（如 deepseek-official/deepseek-flash）则原样拆开。
 */
function hostRoute(ctx, model) {
  const raw = String(model == null ? '' : model).trim();
  if (raw === '') return null;
  const ids = llmProviderIds(ctx);
  const slash = raw.indexOf('/');
  if (slash > 0 && ids.includes(raw.slice(0, slash))) {
    return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) };
  }
  return { provider: HOST_DEFAULT_PROVIDER, model: raw };
}

/**
 * 预检宿主工具是否就绪：dag_work 依赖 dsh-team-hardening 的 spawn_worker / worker_wait。
 * 缺了就在开工前报清楚（而不是让每个子任务各自 spawn 失败 2 次才发现）。
 */
function requireHostTools(ctx, names) {
  const tools = service(ctx, 'tools');
  if (!tools || typeof tools.schemas !== 'function') return { ok: true, missing: [] };
  let list = [];
  try { list = tools.schemas(); } catch { return { ok: true, missing: [] }; }
  const have = new Set((Array.isArray(list) ? list : []).map((s) => String(s && (s.name || s.function?.name) || '')));
  if (have.size === 0) return { ok: true, missing: [] };
  const missing = names.filter((n) => !have.has(n));
  return { ok: missing.length === 0, missing };
}

/** 通过宿主工具通道代调一个工具（spawn_worker / worker_wait 等），返回其业务 value。 */
async function callHostTool(ctx, name, args, exec) {
  const tools = service(ctx, 'tools');
  if (!tools || typeof tools.execute !== 'function') throw new Error('宿主工具通道不可用：tools.execute 缺失');
  const resp = await tools.execute({
    calls: [{ type: 'tool-call', id: 'dag-work-' + name + '-' + Date.now().toString(36), name, arguments: JSON.stringify(args) }],
    signal: exec ? exec.signal : undefined,
    agent: exec ? exec.agent : undefined,
  });
  const first = resp && Array.isArray(resp.results) ? resp.results[0] : null;
  if (!first) throw new Error('工具 ' + name + ' 没有返回结果');
  const result = first.result;
  if (result && result.isError) {
    const err = result.error;
    throw new Error('工具 ' + name + ' 失败：' + (typeof err === 'string' ? err : JSON.stringify(err || '')));
  }
  return result && result.value !== undefined ? result.value : result;
}

/** 从一个 session 的事件流里累加 token（assistant/message 的 data.usage）。 */
function usageFromSession(session) {
  if (!session) return 0;
  let events = [];
  try {
    if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents(0);
    else if (typeof session.ownEvents === 'function') events = session.ownEvents();
  } catch { return 0; }
  let total = 0;
  for (const ev of (Array.isArray(events) ? events : [])) {
    if (!ev || ev.type !== 'assistant/message') continue;
    total += usageTotal(ev.data ? ev.data.usage : null);
  }
  return total;
}

/** 读一个 worker（子 agent）已消耗的 token；取不到 session 时返回 0。 */
async function workerTokens(ctx, childId) {
  if (!childId) return 0;
  let session = null;
  try {
    const agents = service(ctx, 'agents');
    const agent = agents && typeof agents.get === 'function' ? agents.get(childId) : null;
    if (agent && agent.session) session = agent.session;
  } catch { session = null; }
  if (!session) {
    try {
      const sessions = service(ctx, 'sessions');
      session = sessions && typeof sessions.get === 'function' ? sessions.get(childId) : null;
    } catch { session = null; }
  }
  return usageFromSession(session);
}

/* ------------------------------ 工具注册 ------------------------------ */

function registerTools(ctx) {
  ctx.tools.register(defineTool({
    name: 'dag_plan',
    description: '把一句任务描述规划成多模型并发 DAG（有向无环图）。返回确认表：每个节点用什么模型、依赖谁、预计多少次调用/多少分钟。规划结果同时写盘，之后用 dag_run 带 planPath 开跑。规划模型严格校验输出，失败会回喂重试 1 次，仍失败就报错并附原始输出。',
    parameters: {
      task: { type: 'string', required: true, description: '要完成的任务描述（中文即可，越具体越好）' },
      maxNodes: { type: 'number', description: '节点数上限，默认 8，最多 20' },
      hint: { type: 'string', description: '额外要求，比如「输出英文」「必须给出可运行代码」' },
      plannerModel: { type: 'string', description: '指定规划模型（必须在当前可用池里）；默认用池里最强的那个' },
      refreshPool: { type: 'boolean', description: 'true = 重新实测网关模型池（约 60s）；默认用 6 小时内的缓存' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true, description: '是否规划成功' },
          table: { type: 'string', description: '给人看的确认表（markdown）' },
          planPath: { type: 'string', description: '规划 JSON 落盘路径，喂给 dag_run 的 planPath' },
          planJson: { type: 'string', description: '规划 JSON 全文' },
          plannerModel: { type: 'string', description: '实际使用的规划模型' },
          poolSource: { type: 'string', description: '模型池来源：cache / discovered / curated-fallback' },
          error: { type: 'string', description: '失败原因' },
        },
      },
      render: (args, value) => [{ type: 'text', text: value.ok ? value.table + '\n\n规划已存：' + value.planPath + '\n确认后调用 dag_run（planPath 传上面的路径）开跑。' : '规划失败：' + value.error }],
    },
    async execute(args) {
      try {
        const plan = await makePlan(ctx, {
          task: args.task,
          hint: args.hint,
          maxNodes: args.maxNodes,
          plannerModel: args.plannerModel,
          refreshPool: args.refreshPool === true,
        });
        const planPath = await savePlan(plan);
        return {
          ok: true,
          table: plan.table,
          planPath,
          planJson: JSON.stringify({ task: plan.dag.task, dag: plan.dag, estimate: plan.estimate, pool: plan.pool }, null, 2),
          plannerModel: plan.plannerModel,
          poolSource: plan.poolInfo.source,
        };
      } catch (err) {
        return { ok: false, error: describeError(err) };
      }
    },
  }));

  ctx.tools.register(defineTool({
    name: 'dag_run',
    description: '跑一个 DAG：可以传 planPath（dag_plan 的产物），也可以直接传 task（内部先规划再开跑）。按依赖分层并发执行，每层最多 6 个节点同时跑；上游产物进下游上下文（单上游最多 8000 字、总长 60000 字，截头保尾）。调用数超预估 50% 自动停。节点模型不响应或返回空产出时自动切换池内备选模型（failover，同厂商优先，最多 3 个；node.failover=false 可关）。节点产出异常长时自动落盘到 artifacts/ 并向下游注入摘录+文件引用；节点可声明 outputContract 要求 JSON 输出，违约同样触发切换。kind:"shell" 的节点执行一条白名单内的本地命令（不经 shell、cwd 锁 run 目录的 artifacts、超时 120s、输出截断 32KB），不消耗模型调用。产物落 ~/.dsh/dag-runs/<runId>/。支持只重跑部分节点：only 节点列表复用磁盘上游产物，from 表示该节点及其全部下游。',
    parameters: {
      task: { type: 'string', description: '直接给任务描述（与 planPath 二选一）' },
      planPath: { type: 'string', description: 'dag_plan 产出的规划 JSON 路径' },
      hint: { type: 'string', description: '新增规划时的额外要求' },
      maxNodes: { type: 'number', description: '新增规划时的节点上限' },
      only: { type: 'string', description: '只跑这些节点，逗号分隔（复用磁盘上已有的上游产物）' },
      from: { type: 'string', description: '从这个节点开始跑，含其全部下游节点' },
      runsRoot: { type: 'string', description: '产出根目录，默认 ~/.dsh/dag-runs' },
      runId: { type: 'string', description: '指定 runId（默认自动生成 run-YYYYMMDD-HHMMSS-xxxx）' },
      concurrency: { type: 'number', description: '每层并发数，默认 6' },
      refreshPool: { type: 'boolean', description: 'true = 重新实测模型池' },
      maxTokens: { type: 'number', description: 'token 预算上限（可选；超过即停，状态 stopped-tokenbudget）' },
      maxWallClockMs: { type: 'number', description: '墙钟上限毫秒（可选；默认 45 分钟，超过即停 stopped-wallclock）' },
      start: { type: 'boolean', description: 'true = 后台启动并立即返回 jobId（用 dag_status 轮询）；默认 false = 同步等到结束' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true, description: '是否全部成功' },
          runId: { type: 'string', description: '本次运行 id' },
          runDir: { type: 'string', description: '产出目录绝对路径' },
          status: { type: 'string', description: 'done / done-with-failures / stopped-budget / stopped-tokenbudget / stopped-wallclock / cancelled' },
          summary: { type: 'string', description: '汇总表（markdown）' },
          calls: { type: 'number', description: '实际模型调用次数' },
          tokens: { type: 'number', description: '累计 token（total）' },
          durationMs: { type: 'number', description: '墙钟毫秒' },
          started: { type: 'boolean', description: '是否为后台启动（start:true）' },
          jobId: { type: 'string', description: '后台任务 id（等于 runId，用于 dag_status 轮询）' },
          error: { type: 'string', description: '失败原因（整体失败时）' },
        },
      },
      render: (args, value) => [{ type: 'text', text: value.ok || value.runId ? (value.summary || '') + (value.error ? '\n\n' + value.error : '') : '运行失败：' + value.error }],
    },
    async execute(args) {
      const runsRoot = args.runsRoot ? resolvePath(String(args.runsRoot)) : defaultRunsRoot();
      let runId = null;
      try {
        let dag = null;
        let pool = [];
        if (args.planPath) {
          const file = resolvePath(String(args.planPath));
          const raw = JSON.parse(await readFile(file, 'utf8'));
          const savedDag = raw.dag && Array.isArray(raw.dag.nodes) ? raw.dag : raw;
          pool = Array.isArray(raw.pool) && raw.pool.length > 0 ? raw.pool : savedDag.nodes.map((n) => n.model).filter(Boolean);
          dag = validatePlan(savedDag, { pool, maxNodes: Math.max(savedDag.nodes.length, 1) });
          if (dag.task == null || dag.task === '') dag.task = raw.task || null;
        } else if (args.task) {
          const plan = await makePlan(ctx, {
            task: args.task,
            hint: args.hint,
            maxNodes: args.maxNodes,
            refreshPool: args.refreshPool === true,
          });
          dag = plan.dag;
          pool = plan.pool;
        } else {
          return { ok: false, error: 'task 与 planPath 至少给一个' };
        }

        const gateway = await resolveGateway(ctx);
        runId = args.runId ? safeId(args.runId) : newRunId('run');
        const reuse = {};
        if (args.only || args.from) {
          const existing = await readAllNodeOutputs(runsRoot, runId);
          for (const [id, out] of Object.entries(existing || {})) if (out && out.status === 'ok') reuse[id] = out;
        }
        const only = args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null;
        const runOptions = {
          dag,
          gateway,
          runsRoot,
          runId,
          pool,
          only,
          from: args.from || null,
          reuseOutputs: Object.keys(reuse).length > 0 ? reuse : null,
          concurrency: args.concurrency ? clampInt(args.concurrency, 1, 16, 6) : undefined,
          maxTokens: args.maxTokens != null ? Number(args.maxTokens) : undefined,
          maxWallClockMs: args.maxWallClockMs != null ? Number(args.maxWallClockMs) : undefined,
        };
        const paths = runPaths(runsRoot, runId);

        // 两段式：start:true 只落 job.json 并立即返回，DAG 在后台继续跑（dag_status 轮询 manifest/job）。
        if (args.start === true) {
          await writeJob(paths, {
            runId,
            status: 'running',
            startedAt: new Date().toISOString(),
            started: true,
            task: dag.task || null,
            nodes: dag.nodes.map((n) => n.id),
          });
          (async () => {
            try {
              const result = await runDag(runOptions);
              await writeJob(paths, {
                runId,
                status: result.status,
                finishedAt: result.finishedAt,
                calls: result.spent,
                tokens: result.tokens ? result.tokens.total : 0,
                durationMs: result.durationMs,
              });
            } catch (err) {
              await writeJob(paths, { runId, status: 'failed', finishedAt: new Date().toISOString(), error: describeError(err) }).catch(() => {});
            }
          })();
          return { ok: true, started: true, jobId: runId, runId, runDir: paths.runDir, status: 'running' };
        }

        const result = await runDag(runOptions);
        return {
          ok: result.status === 'done',
          runId,
          runDir: paths.runDir,
          status: result.status,
          summary: renderSummary(result, dag),
          calls: result.spent,
          tokens: result.tokens ? result.tokens.total : 0,
          durationMs: result.durationMs,
        };
      } catch (err) {
        const paths = runId ? runPaths(runsRoot, runId) : null;
        return { ok: false, runId: runId || undefined, runDir: paths ? paths.runDir : undefined, error: describeError(err) };
      }
    },
  }));

  ctx.tools.register(defineTool({
    name: 'dag_status',
    description: '读磁盘上的 DAG 运行记录（插件不持有状态，刷新即恢复）：不给 runId 就列最近的运行；给 runId 就看该运行的节点状态表；再给 node 就看那个节点的完整产物。',
    parameters: {
      runId: { type: 'string', description: '运行 id；省略则列出最近几次运行' },
      node: { type: 'string', description: '节点 id：返回该节点的完整产物文本；传 "REPORT" 返回论证会 REPORT.md' },
      runsRoot: { type: 'string', description: '产出根目录，默认 ~/.dsh/dag-runs' },
      limit: { type: 'number', description: '列出运行条数，默认 10' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true, description: '是否读到' },
          text: { type: 'string', description: '给人看的文本（列表或状态表或产物）' },
          runId: { type: 'string', description: '运行 id' },
          status: { type: 'string', description: '运行状态' },
          error: { type: 'string', description: '失败原因' },
        },
      },
      render: (args, value) => [{ type: 'text', text: value.ok ? value.text : ('读取失败：' + value.error) }],
    },
    async execute(args) {
      const runsRoot = args.runsRoot ? resolvePath(String(args.runsRoot)) : defaultRunsRoot();
      try {
        if (!args.runId) {
          const runs = await listRuns(runsRoot, { limit: clampInt(args.limit, 1, 50, 10) });
          if (runs.length === 0) return { ok: true, text: '还没有运行记录（目录：' + runsRoot + '）' };
          const lines = ['# 最近运行（' + runsRoot + '）', '', '| runId | 状态 | 任务 | 创建时间 |', '|---|---|---|---|'];
          for (const r of runs) {
            const m = r.manifest || {};
            const task = m.task ? String(m.task).replace(/\|/g, '\\|').slice(0, 40) : '—';
            lines.push('| ' + r.runId + ' | ' + (m.status || '?') + ' | ' + task + ' | ' + (m.createdAt || '?') + ' |');
          }
          return { ok: true, text: lines.join('\n') };
        }
        const runId = safeId(args.runId);
        const manifest = await readManifestWithJobFallback(runsRoot, runId);
        const outputs = await readAllNodeOutputs(runsRoot, runId);
        if (!manifest && Object.keys(outputs).length === 0) {
          return { ok: false, runId, error: '找不到运行记录 ' + runId };
        }
        if (args.node) {
          const want = String(args.node);
          if (want === 'REPORT' || want === 'report') {
            const rep = await readReport(runsRoot, runId);
            if (!rep) return { ok: false, runId, error: '运行 ' + runId + ' 没有 REPORT.md（可能是普通 dag_run；dag_debate / dag_work 才会写报告）' };
            return { ok: true, runId, status: manifest ? manifest.status : '', text: rep };
          }
          const env = outputs[args.node];
          if (!env) return { ok: false, runId, error: '运行 ' + runId + ' 里没有节点 ' + args.node };
          const head = '节点 ' + args.node + ' — 状态 ' + env.status + '，模型 ' + (env.model || '—') + '，耗时 ' + (typeof env.elapsed === 'number' ? (env.elapsed / 1000).toFixed(1) + 's' : '—');
          return { ok: true, runId, status: manifest ? manifest.status : '', text: head + '\n\n' + (env.output || '(无输出)') };
        }
        const rows = nodeRows(manifest, outputs);
        return { ok: true, runId, status: manifest ? manifest.status : '', text: renderStatusTable(manifest, rows) };
      } catch (err) {
        return { ok: false, error: describeError(err) };
      }
    },

  }));

  ctx.tools.register(defineTool({
    name: 'dag_debate',
    description: '多模型团队论证会（无裁判版，多轮收敛）：N 个异构模型（2-5，默认 3，厂商分散优先）组成一个工作团队——提案组 P1..PN 各自独立提交完整方案（统一五段模板，不指派视角），评审组 C1..CN 读全部方案后用 JSON 契约硬约束逐一交锋（必须逐字引用原话 + 指出最致命弱点），综合组 S（协调者）输出 JSON 收敛报告（converged 判定 + 五段报告，redundant 起草 + judge 择优，不裁决）；若判定未收敛则进入下一轮：每个提案人拿着上一轮自己的方案 + 别人对自己的点评 + 收敛报告修订出新版，再评审再收敛，最多 rounds 轮（默认 2，上限 5）。最终产出逐轮方案卡片 + 点评 + 收敛报告 + 中性对比表（最终一轮），全部发言原样呈现，AI 不做结论，拍板权在用户。产物落 ~/.dsh/dag-runs/<runId>/（含 REPORT.md），dag_status/面板可回查全程。',
    parameters: {
      idea: { type: 'string', required: true, description: '要论证的项目想法/议题（一句话，越具体越好）' },
      debaters: { type: 'number', description: '辩手数量 2-5，默认 3' },
      hint: { type: 'string', description: '额外要求，比如「输出英文」「面向个人开发者」' },
      coordinator: { type: 'string', description: '综合组协调者模型（必须在线可选，默认取第一个辩手）' },
      redundant: { type: 'number', description: '综合组起草份数 1-4，默认 2（redundant 起草 + judge 择优）' },
      rounds: { type: 'number', description: '收敛轮数上限 1-5，默认 2（综合组判定收敛或到达上限即停）' },
      maxTokens: { type: 'number', description: '跨轮总 token 预算上限（可选；超过即停，状态 stopped-tokenbudget）' },
      runsRoot: { type: 'string', description: '产出根目录，默认 ~/.dsh/dag-runs' },
      runId: { type: 'string', description: '指定 runId（默认自动生成 deb-YYYYMMDD-HHMMSS-xxxx）' },
      concurrency: { type: 'number', description: '每层并发数，默认 6' },
      refreshPool: { type: 'boolean', description: 'true = 重新实测模型池' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true, description: '是否全部辩手成功' },
          runId: { type: 'string', description: '本次论证会 runId' },
          runDir: { type: 'string', description: '产出目录绝对路径' },
          status: { type: 'string', description: 'done / done-with-failures / stopped-budget / stopped-tokenbudget / stopped-wallclock / cancelled' },
          debaters: { type: 'string', description: '参会的辩手模型（逗号分隔）' },
          coordinator: { type: 'string', description: '综合组协调者模型' },
          rounds: { type: 'number', description: '实际执行的收敛轮数' },
          converged: { type: 'boolean', description: '最终一轮综合组是否判定已收敛（null=无法解析判定）' },
          report: { type: 'string', description: '方案汇总报告（markdown：逐轮方案卡片+点评+收敛报告+中性对比表，裁决留白）' },
          calls: { type: 'number', description: '实际模型调用次数（多轮累计）' },
          tokens: { type: 'number', description: '累计 token（total，多轮累计）' },
          durationMs: { type: 'number', description: '墙钟毫秒（多轮累计）' },
          error: { type: 'string', description: '失败原因（整体失败时）' },
        },
      },
      render: (args, value) => [{ type: 'text', text: value.ok || value.runId ? (value.report || '') + (value.error ? '\n\n' + value.error : '') : '论证会失败：' + value.error }],
    },
    async execute(args) {
      const runsRoot = args.runsRoot ? resolvePath(String(args.runsRoot)) : defaultRunsRoot();
      let runId = null;
      try {
        if (!args.idea || String(args.idea).trim() === '') return { ok: false, error: 'idea 必填：给出要论证的项目想法' };
        const gateway = await resolveGateway(ctx);
        const poolInfo = await loadPool(gateway, { refresh: args.refreshPool === true });
        const pool = poolInfo.pool || [];
        const debaters = pickDebaters(pool, clampInt(args.debaters, 2, 5, 3));
        const idea = String(args.idea).trim();
        const maxRounds = clampInt(args.rounds, 1, MAX_ROUNDS, DEFAULT_ROUNDS);
        const coordinator = (args.coordinator && debaters.includes(String(args.coordinator).trim()))
          ? String(args.coordinator).trim()
          : debaters[0];
        runId = args.runId ? safeId(args.runId) : newRunId('deb');
        const concurrency = args.concurrency ? clampInt(args.concurrency, 1, 16, 6) : undefined;

        // 多轮收敛的循环在 debaterun.js（可注入、可单测）；这里只负责解析参数与落 REPORT。
        // maxTokens 映射为跨轮总 token 上限：debaterun 的 acc 层逐轮累计校验，
        // 同时下传给每轮 runDag（轮内 token 闸也吃到同一上限）。
        const debate = await runDebateRounds({
          idea, debaters, hint: args.hint ? String(args.hint) : '', coordinator, redundant: args.redundant,
          maxRounds, runsRoot, runId, gateway, pool, concurrency,
          maxTotalTokens: args.maxTokens != null ? Number(args.maxTokens) : undefined,
        });
        const allRoundMeta = debate.rounds;
        const report = renderDebateReport(debate.merged, debaters, { idea, allRoundMeta });
        const paths = runPaths(runsRoot, runId);
        await writeReport(paths, report);
        const finalMeta = allRoundMeta[allRoundMeta.length - 1];
        return {
          ok: debate.status === 'done',
          runId,
          runDir: paths.runDir,
          status: debate.status,
          debaters: debaters.join(', '),
          coordinator,
          rounds: allRoundMeta.length,
          converged: finalMeta && finalMeta.syn ? finalMeta.syn.converged : null,
          report,
          calls: debate.calls,
          tokens: debate.tokens,
          durationMs: debate.durationMs,
        };
      } catch (err) {
        const paths = runId ? runPaths(runsRoot, runId) : null;
        return { ok: false, runId: runId || undefined, runDir: paths ? paths.runDir : undefined, error: describeError(err) };
      }
    },
  }));

  ctx.tools.register(defineTool({
    name: 'dag_work',
    description: '并行分工流水线（三段式，团队式而非议会式）：Stage1 由旗舰模型把大目标拆成 N 个「写权限互斥」的子任务并为每个子任务定死 outputContract（目标写入路径 / 导出符号 / 验收断言）；Stage2 用 dsh-team-hardening 的 spawn_worker 并发拉起子任务，默认调度轻量 Flash 级模型，某子任务契约不达标重试 1 次仍失败才自动升级到旗舰模型兜底；Stage3 总控复核契约（重跑断言）+ 检测文件覆盖冲突 + 输出集成验收报告。硬预算默认 120000 token（85% 预警、100% 熔断并保留已完成子任务产物）。派发给 Stage2 Worker 的上下文只含「全局接口契约 + 当前子任务描述」，不含任何历史对话。产物落 ~/.dsh/dag-runs/<runId>/（REPORT.md + run.json + nodes/），dag_status 可回查。',
    parameters: {
      task: { type: 'string', required: true, description: '要完成的大目标（越具体越好；会被 Stage1 拆成多个子任务）' },
      root: { type: 'string', description: '子任务写入的根目录（Worker 的 cwd），默认当前工作目录' },
      hint: { type: 'string', description: '额外要求，比如「必须 TypeScript」「不要引入新依赖」' },
      maxSubtasks: { type: 'number', description: '子任务数上限 1-12，默认 6' },
      flagship: { type: 'string', description: 'Stage1/Stage3 与兜底用的旗舰模型（池内名）；默认自动挑' },
      lights: { type: 'string', description: 'Stage2 轻量模型梯队，逗号分隔；默认自动挑 2 个 Flash 级' },
      maxTotalTokens: { type: 'number', description: '硬预算上限（token），默认 120000；85% 预警、100% 熔断' },
      concurrency: { type: 'number', description: 'Stage2 并发 Worker 数 1-16，默认 6' },
      workerTimeoutMs: { type: 'number', description: '单个 Worker 等待上限毫秒，默认 600000' },
      allowExec: { type: 'boolean', description: 'true = 允许契约 cmd_exitcode 执行 node/python/npm 等解释器与测试工具（默认 false 只放行只读命令）' },
      runsRoot: { type: 'string', description: '产出根目录，默认 ~/.dsh/dag-runs' },
      runId: { type: 'string', description: '指定 runId（默认自动生成 work-YYYYMMDD-HHMMSS-xxxx）' },
      refreshPool: { type: 'boolean', description: 'true = 重新实测模型池' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true, description: '是否全部子任务达标且总装通过' },
          runId: { type: 'string', description: '本次流水线 runId' },
          runDir: { type: 'string', description: '产出目录绝对路径' },
          status: { type: 'string', description: 'done / done-with-failures / stopped-budget' },
          flagship: { type: 'string', description: 'Stage1/Stage3 用的旗舰模型' },
          lights: { type: 'string', description: 'Stage2 轻量梯队（逗号分隔）' },
          subtasks: { type: 'number', description: '子任务数' },
          passed: { type: 'number', description: '契约达标的子任务数' },
          upgraded: { type: 'number', description: '因契约失败升级到旗舰兜底的子任务数' },
          tokens: { type: 'number', description: '累计 token 消耗' },
          budgetLimit: { type: 'number', description: 'token 硬上限' },
          budgetRatio: { type: 'number', description: '预算使用比例 0-1' },
          conflicts: { type: 'string', description: '文件覆盖冲突（正常应为空）' },
          report: { type: 'string', description: '执行报告（markdown：子任务契约表 + 冲突检查 + 契约复核回归 + 总装验收）' },
          error: { type: 'string', description: '失败原因（整体失败时）' },
        },
      },
      render: (args, value) => [{ type: 'text', text: value.ok || value.runId ? (value.report || '') + (value.error ? '\n\n' + value.error : '') : '流水线失败：' + value.error }],
    },
    async execute(args, exec) {
      const runsRoot = args.runsRoot ? resolvePath(String(args.runsRoot)) : defaultRunsRoot();
      let runId = null;
      let paths = null;
      try {
        if (!args.task || String(args.task).trim() === '') return { ok: false, error: 'task 必填：给出要让流水线完成的大目标' };
        const task = String(args.task).trim();
        const root = args.root ? resolvePath(String(args.root)) : process.cwd();

        const pre = requireHostTools(ctx, ['spawn_worker', 'worker_wait']);
        if (!pre.ok) {
          throw new Error('dag_work 需要 dsh-team-hardening 提供的 ' + pre.missing.join(' / ')
            + '（未在宿主注册）。请先启用该插件（DSH_TEAM_HARDENING 不为 off）并重启 DSH。');
        }
        let killTool = null;
        {
          const tools = service(ctx, 'tools');
          if (tools && typeof tools.schemas === 'function') {
            try {
              const list = tools.schemas();
              const have = new Set((Array.isArray(list) ? list : []).map((s) => String(s && (s.name || s.function?.name) || '')));
              if (have.has('worker_kill')) killTool = 'worker_kill';
              else if (have.has('worker_cancel')) killTool = 'worker_cancel';
            } catch { killTool = null; }
          }
        }

        const gateway = await resolveGateway(ctx);
        const poolInfo = await loadPool(gateway, { refresh: args.refreshPool === true });
        const pool = Array.isArray(poolInfo.pool) ? poolInfo.pool : [];
        const askedFlagship = args.flagship ? String(args.flagship).trim() : '';
        const askedLights = args.lights
          ? String(args.lights).split(',').map((s) => s.trim()).filter((s) => s !== '')
          : null;
        if (askedFlagship && pool.length > 0 && !pool.includes(askedFlagship)) {
          throw new Error('指定的 flagship 模型不在当前可用池内：' + askedFlagship);
        }
        if (askedLights && askedLights.length > 0 && pool.length > 0) {
          const badLights = askedLights.filter((m) => !pool.includes(m));
          if (badLights.length > 0) {
            throw new Error('指定的 lights 模型不在当前可用池内：' + badLights.join(', '));
          }
        }
        const picked = pickWorkModels(pool, {
          flagship: askedFlagship || undefined,
          lights: askedLights && askedLights.length > 0 ? askedLights.length : 2,
        });
        const flagship = askedFlagship || picked.flagship;
        const lights = (askedLights && askedLights.length > 0) ? askedLights : picked.lights;
        if (!flagship) throw new Error('拿不到可用模型：模型池为空，无法选 Stage1 旗舰模型');

        const budget = createBudget({ maxTotalTokens: clampInt(args.maxTotalTokens, 1000, 100000000, DEFAULT_MAX_TOTAL_TOKENS) });
        const workerTimeoutMs = clampInt(args.workerTimeoutMs, 1000, 3600000, 600000);
        const allowExec = args.allowExec === true;
        runId = args.runId ? safeId(args.runId) : newRunId('work');
        paths = runPaths(runsRoot, runId);

        const checker = await loadChecker();
        const spawnWorker = async (spec) => {
          const route = hostRoute(ctx, spec.model);
          if (!route) throw new Error('spawn_worker 缺少模型路由');
          return callHostTool(ctx, 'spawn_worker', {
            prompt: spec.prompt,
            model: route.model,
            provider: route.provider,
            contract: spec.contract,
            label: spec.label,
            cwd: spec.cwd,
            watchdog_ms: workerTimeoutMs,
          }, exec);
        };
        const waitWorker = async (workerId, timeoutMs) => callHostTool(ctx, 'worker_wait', {
          worker_id: workerId,
          timeout_ms: clampInt(timeoutMs, 1000, 3600000, workerTimeoutMs),
        }, exec);
        const killWorker = killTool
          ? async (workerId) => callHostTool(ctx, killTool, { worker_id: workerId }, exec)
          : undefined;
        const usageOf = async (childId) => workerTokens(ctx, childId);

        const startedAt = Date.now();
        await writeManifest(paths, {
          version: 1,
          kind: 'work',
          runId,
          task,
          root,
          status: 'running',
          flagship,
          lights,
          budgetLimit: budget.limit,
          createdAt: new Date(startedAt).toISOString(),
        });

        const outcome = await runWork({
          task,
          root,
          hint: args.hint ? String(args.hint) : '',
          maxSubtasks: clampInt(args.maxSubtasks, 1, MAX_SUBTASKS_CAP, DEFAULT_MAX_SUBTASKS),
          gateway,
          budget,
          flagship,
          lights,
          concurrency: clampInt(args.concurrency, 1, 16, 6),
          workerTimeoutMs,
          allowExec,
          spawnWorker,
          waitWorker,
          killWorker,
          usageOf,
          runChecks: checker.runChecks,
        });

        const durationMs = Date.now() - startedAt;
        const results = outcome.results || {};
        const regMap = new Map((outcome.regressions || []).map((x) => [x.id, x.detail]));
        const passed = (outcome.subtasks || []).filter((st) => results[st.id] && results[st.id].status === 'passed' && !regMap.has(st.id)).length;
        const upgraded = (outcome.subtasks || []).filter((st) => results[st.id] && results[st.id].upgraded).length;

        const report = renderWorkReport({
          task,
          runId,
          flagship,
          lights,
          budget: outcome.budget,
          subtasks: outcome.subtasks,
          results,
          conflicts: outcome.conflicts,
          regressions: outcome.regressions,
          stage3: outcome.stage3,
          error: '',
        });
        await writeReport(paths, report);
        await updateManifest(runsRoot, runId, {
          status: outcome.status,
          durationMs,
          tokens: outcome.budget ? outcome.budget.used : 0,
          subtasks: (outcome.subtasks || []).length,
          subtaskList: (outcome.subtasks || []).map((st) => ({
            id: st.id,
            title: st.title,
            files: st.files,
            model: (results[st.id] && results[st.id].model) || '',
          })),
          passed,
          upgraded,
          conflicts: (outcome.conflicts || []).length,
          regressions: (outcome.regressions || []).length,
          warnings: outcome.warnings || [],
        });
        for (const st of (outcome.subtasks || [])) {
          const r = results[st.id] || {};
          const regDetail = regMap.get(st.id) || '';
          const nodeOk = r.status === 'passed' && !regDetail;
          const nodeStatus = nodeOk ? 'ok' : (r.status === 'skipped' ? 'skipped' : 'failed');
          const attemptsCount = Array.isArray(r.attempts) ? r.attempts.length : 0;
          const checksCount = st.contract && Array.isArray(st.contract.checks) ? st.contract.checks.length : 0;
          const outputSummary = [
            '子任务：' + st.id + '「' + st.title + '」',
            '文件：' + (st.files || []).join(', '),
            '模型：' + (r.model || '—') + (r.upgraded ? '（已升级旗舰）' : ''),
            '尝试次数：' + attemptsCount + '；tokens：' + (r.tokens || 0) + '；契约检查：' + checksCount + ' 条',
            '结果：' + (nodeOk ? '达标（复核通过）' : (regDetail ? '复核回归：' + regDetail : (r.error || r.status || 'failed'))),
          ].join('\n');
          await writeNodeOutput(runsRoot, runId, st.id, {
            nodeId: st.id,
            status: nodeStatus,
            model: r.model || '',
            tokens: r.tokens || 0,
            elapsed: typeof r.elapsedMs === 'number' ? r.elapsedMs : null,
            output: outputSummary,
            error: regDetail || (r.error ? String(r.error) : null),
            contract: r.contract || null,
            upgraded: r.upgraded === true,
            files: st.files,
          });
        }

        const conflictsText = (outcome.conflicts || []).length === 0
          ? ''
          : outcome.conflicts.map((c) => c.file + ' ← ' + c.owners.join('/')).join('; ');
        return {
          ok: outcome.status === 'done',
          runId,
          runDir: paths.runDir,
          status: outcome.status,
          flagship,
          lights: lights.join(', '),
          subtasks: (outcome.subtasks || []).length,
          passed,
          upgraded,
          tokens: outcome.budget ? outcome.budget.used : 0,
          budgetLimit: outcome.budget ? outcome.budget.limit : 0,
          budgetRatio: outcome.budget ? outcome.budget.ratio : 0,
          conflicts: conflictsText,
          report,
        };
      } catch (err) {
        const error = describeError(err);
        try {
          if (paths) {
            await updateManifest(runsRoot, runId, { status: 'failed', error });
            await writeReport(paths, renderWorkReport({
              task: args.task ? String(args.task) : '',
              runId: runId || '',
              flagship: '',
              lights: [],
              budget: null,
              subtasks: [],
              results: {},
              conflicts: [],
              regressions: [],
              stage3: '',
              error,
            }));
          }
        } catch { /* 落盘失败不掩盖原始错误 */ }
        return { ok: false, runId: runId || undefined, runDir: paths ? paths.runDir : undefined, error };
      }
    },
  }));
}

/* ------------------------------ 面板数据路由 ------------------------------ */

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = code;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

function rejected(ctx, req, res) {
  const connection = service(ctx, 'connection');
  if (!connection || typeof connection.requestRejection !== 'function') return false;
  const rejection = connection.requestRejection(req);
  if (rejection === undefined) return false;
  res.statusCode = rejection;
  res.end();
  return true;
}

function registerRoutes(ctx) {
  const base = '/dsh-dag-fanout';

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: base + '/runs',
    handler: async (req, res) => {
      if (rejected(ctx, req, res)) return;
      if (req.method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return; }
      try {
        const runsRoot = defaultRunsRoot();
        const runs = await listRuns(runsRoot, { limit: 20 });
        sendJson(res, 200, {
          runsRoot,
          runs: runs.map((r) => ({
            runId: r.runId,
            mtime: r.mtime,
            status: r.manifest ? r.manifest.status : null,
            task: r.manifest ? r.manifest.task : null,
            createdAt: r.manifest ? r.manifest.createdAt : null,
            durationMs: r.manifest ? r.manifest.durationMs || null : null,
            counts: r.manifest ? r.manifest.counts || null : null,
          })),
        });
      } catch (err) { sendJson(res, 500, { error: describeError(err) }); }
    },
  }), 'dag-fanout: GET ' + base + '/runs');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: base + '/run',
    handler: async (req, res) => {
      if (rejected(ctx, req, res)) return;
      if (req.method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return; }
      try {
        const url = new URL(String(req.url), 'http://localhost');
        const runId = url.searchParams.get('runId');
        if (!runId) { sendJson(res, 400, { error: 'runId is required' }); return; }
        const runsRoot = defaultRunsRoot();
        const sid = safeId(runId);
        const manifest = await readManifestWithJobFallback(runsRoot, sid);
        const outputs = await readAllNodeOutputs(runsRoot, sid);
        if (!manifest && Object.keys(outputs).length === 0) {
          sendJson(res, 404, { error: '找不到运行记录 ' + runId });
          return;
        }
        const rows = nodeRows(manifest, outputs);
        const hasReport = (await readReport(runsRoot, sid)) !== null;
        sendJson(res, 200, { runId, runsRoot, manifest, nodes: rows, hasReport });
      } catch (err) { sendJson(res, 500, { error: describeError(err) }); }
    },
  }), 'dag-fanout: GET ' + base + '/run');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: base + '/node',
    handler: async (req, res) => {
      if (rejected(ctx, req, res)) return;
      if (req.method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return; }
      try {
        const url = new URL(String(req.url), 'http://localhost');
        const runId = url.searchParams.get('runId');
        const nodeId = url.searchParams.get('nodeId');
        if (!runId || !nodeId) { sendJson(res, 400, { error: 'runId and nodeId are required' }); return; }
        const runsRoot = defaultRunsRoot();
        const sid = safeId(runId);
        if (nodeId === 'REPORT' || nodeId === 'report') {
          const rep = await readReport(runsRoot, sid);
          if (rep === null) { sendJson(res, 404, { error: 'no REPORT.md for ' + runId }); return; }
          sendJson(res, 200, { runId, nodeId: 'REPORT', envelope: { nodeId: 'REPORT', status: 'ok', model: '(report)', output: rep } });
          return;
        }
        const outputs = await readAllNodeOutputs(runsRoot, sid);
        const env = outputs[nodeId];
        if (!env) { sendJson(res, 404, { error: 'no node ' + nodeId }); return; }
        sendJson(res, 200, { runId, nodeId, envelope: env });
      } catch (err) { sendJson(res, 500, { error: describeError(err) }); }
    },
  }), 'dag-fanout: GET ' + base + '/node');
}

/* ------------------------------ 入口 ------------------------------ */

export function apply(ctx) {
  registerTools(ctx);
  ctx.inject(['webServer'], (scoped) => {
    registerRoutes(scoped);
  });
}
