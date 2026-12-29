/**
 * dsh-dag-fanout / engine.js
 *
 * 通用多模型并发 DAG 执行内核。纯 Node，不依赖 DSH ctx —— 便于在本机直接跑测试，
 * 也让插件层只剩「取凭据 / 注册工具 / 渲染面板」这点薄壳。
 *
 * 设计要点（已由用户逐条拍板）：
 *  - 节点声明 kind：text 直连网关（全量模型池），agent 交给宿主代理（受 DSH 白名单限制），shell 执行一条白名单内的本地命令（不经 shell、cwd 锁 run 目录、超时截断）。
 *  - 极薄纪律作为 system prompt，不扮演角色、不写开场白。
 *  - 上游上下文按依赖顺序拼接，单个上游超限截头保尾，总长再截。
 *  - 冗余默认关；开启时并行 N 份 + judge 输出 SELECTED: k，解析失败取第 1 份并标 judge_failed。
 *  - 失败不整体重跑：失败节点写占位并在结果里显式标注，绝不掩盖。
 *  - 预估调用数超出 50% 自动停（预算闸）。
 */

import { runPaths, writeNodeOutput, writeManifest, writeSummary, updateManifest, writeArtifact, writePool } from './store.js';
import { isRetryable } from './errors.js';
import { spawn } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';
import { ensureDir } from './fsutil.js';
import { SHELL_ALLOW, SHELL_DENY, READONLY_GIT_SUBCOMMANDS, DENIED_GIT_FLAGS, scrubbedEnv, checkGitArgv, extractPathCandidates } from './allowlist.js';

/** Q21：极薄纪律。只加这一条，不重建团队章程。 */
export const DISCIPLINE =
  '你是流水线中的一个节点。只完成分配给你的这一件事，输出直接可用的成品，不解释过程，不写「好的，我来」这类开场白，不重复上游已给出的内容。';

export const DISCIPLINE_TAIL = '不确定时在末尾单列 ASSUMPTIONS:';

export const LIMITS = {
  maxUpstreamChars: 8000,
  maxTotalUpstreamChars: 60000,
  concurrency: 6,
  timeoutTextMs: 180000,
  timeoutAgentMs: 600000,
  retries: 2,
  backoffMs: [2000, 8000],
  budgetSlack: 1.5,
  failoverMax: 3,
  artifactThreshold: 8000,
  artifactHeadChars: 800,
  timeoutShellMs: 120000,
  shellOutMaxChars: 32000,
  maxWallClockMs: 45 * 60 * 1000,
  maxTotalTokens: null,
};

/* ---------------------------- shell 节点白名单（P0-1） ---------------------------- */

/**
 * 白名单表已统一收敛到 lib/allowlist.js（单一事实源，shell 节点与 cmd_exitcode 共用）。
 * 这里只做 re-export，保持既有的 import { SHELL_ALLOW } from './engine.js' 不失效。
 */
export { SHELL_ALLOW, SHELL_DENY, READONLY_GIT_SUBCOMMANDS, DENIED_GIT_FLAGS } from './allowlist.js';
const KIND = new Set(['text', 'agent', 'shell']);
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export class DagError extends Error {
  constructor(message, extra) {
    super(message);
    this.name = 'DagError';
    Object.assign(this, extra || {});
  }
}

/* ------------------------------ 图校验 ------------------------------ */

/**
 * Q-contract：JSON 输出契约（超越文本第二步，P2/P5 融合）。
 * raw.outputContract = { type:'json', required:[key...], requiredAny?:[key...] }
 * 仅 type==='json' 且 required 为非空字符串数组时启用；否则返回 null 不约束。
 */
export function normalizeContract(raw, nodeId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (String(raw.type || '') !== 'json') return null;
  const required = Array.isArray(raw.required) ? raw.required.map((k) => String(k).trim()).filter(Boolean) : [];
  if (required.length === 0) throw new DagError('node "' + (nodeId || '?') + '": outputContract.required must be a non-empty array of keys');
  const requiredAny = Array.isArray(raw.requiredAny) ? raw.requiredAny.map((k) => String(k).trim()).filter(Boolean) : [];
  let each = null;
  if (raw.each && typeof raw.each === 'object' && !Array.isArray(raw.each)) {
    const key = String(raw.each.key || '').trim();
    const req = Array.isArray(raw.each.required) ? raw.each.required.map((k) => String(k).trim()).filter(Boolean) : [];
    const any = Array.isArray(raw.each.requiredAny) ? raw.each.requiredAny.map((k) => String(k).trim()).filter(Boolean) : [];
    if (key && (req.length > 0 || any.length > 0)) each = { key, required: req, requiredAny: any };
  }
  const out = { type: 'json', required, requiredAny };
  if (each) out.each = each;
  if (Array.isArray(raw.expectedTargets)) {
    const expectedTargets = raw.expectedTargets.map((x) => String(x).trim()).filter(Boolean);
    if (expectedTargets.length > 0) out.expectedTargets = expectedTargets;
  }
  if (raw.targetAliases && typeof raw.targetAliases === 'object' && !Array.isArray(raw.targetAliases)) {
    const targetAliases = {};
    for (const [k, v] of Object.entries(raw.targetAliases)) {
      const key = String(k || '').trim().toLowerCase();
      const val = String(v == null ? '' : v).trim();
      if (key && val) targetAliases[key] = val;
    }
    if (Object.keys(targetAliases).length > 0) out.targetAliases = targetAliases;
  }
  return out;
}

/** 从模型输出抠 JSON 对象：容忍代码围栏与前后废话（与 planner.extractJson 同思路，本模块自包含）。 */
function extractJsonObject(text) {
  const s = String(text == null ? '' : text).trim();
  const fence = String.fromCharCode(96).repeat(3);
  // 注意：这里必须是**双反斜杠**。写成单反斜杠时，字符串字面量会把 \s 变成 s、
  // \S 变成 S，运行时正则成了 (?:json)?s*([sS]*?)，永远匹配不到围栏
  // （P2：审计指出的 JSON Fence 提取正则转义错误）。
  const fenceRe = new RegExp(fence + '(?:json)?' + '\\s*([\\s\\S]*?)' + fence, 'i');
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

/**
 * 契约字段的「空值」判定：undefined/null、空白字符串、空数组、空对象都算缺失。
 * required / requiredAny / each 三类校验共用同一把尺子。
 */
export function isEmptyContractValue(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

/**
 * 校验文本是否满足契约。返回 { ok, error?, missing?, parsed? }
 * 无契约时恒 ok。契约不满足视为「未完成」，走 failover 换模型（EMPTY_OUTPUT 同语义）。
 */
export function contractCheck(contract, text) {
  if (!contract) return { ok: true };
  const parsed = extractJsonObject(text);
  if (!parsed) return { ok: false, error: 'no-parseable-json（输出不是可解析的 JSON 对象）' };
  const missing = contract.required.filter((k) => isEmptyContractValue(parsed[k]));
  if (missing.length > 0) return { ok: false, error: 'missing-keys: ' + missing.join(','), missing };
  const anyKeys = Array.isArray(contract.requiredAny) ? contract.requiredAny : [];
  if (anyKeys.length > 0) {
    const anyOk = anyKeys.some((k) => !isEmptyContractValue(parsed[k]));
    if (!anyOk) return { ok: false, error: 'requiredAny-none-of: ' + anyKeys.join(','), missing: anyKeys };
  }
  if (contract.each) {
    const arr = parsed[contract.each.key];
    if (!Array.isArray(arr) || arr.length === 0) {
      return { ok: false, error: 'each: ' + contract.each.key + ' must be a non-empty array' };
    }
    for (let i = 0; i < arr.length; i += 1) {
      const el = arr[i];
      if (!el || typeof el !== 'object' || Array.isArray(el)) {
        return { ok: false, error: 'each: ' + contract.each.key + '[' + i + '] is not an object' };
      }
      const miss = contract.each.required.filter((k) => isEmptyContractValue(el[k]));
      if (miss.length > 0) return { ok: false, error: 'each: ' + contract.each.key + '[' + i + '] missing-keys: ' + miss.join(','), missing: miss };
      if (contract.each.requiredAny.length > 0) {
        const anyOk = contract.each.requiredAny.some((k) => !isEmptyContractValue(el[k]));
        if (!anyOk) return { ok: false, error: 'each: ' + contract.each.key + '[' + i + '] requiredAny-none-of: ' + contract.each.requiredAny.join(',') };
      }
    }
    if (Array.isArray(contract.expectedTargets) && contract.expectedTargets.length > 0) {
      const expected = new Set(contract.expectedTargets);
      const aliases = contract.targetAliases || null;
      const seenTargets = new Set();
      for (const el of arr) {
        const rawTarget = String(el.target == null ? '' : el.target).trim();
        const mapped = (aliases && aliases[rawTarget.toLowerCase()]) || rawTarget;
        if (!expected.has(mapped)) {
          return { ok: false, error: 'each: missing-or-invalid-targets (expected ' + contract.expectedTargets.join(',') + ')' };
        }
        seenTargets.add(mapped);
      }
      if (seenTargets.size < expected.size) {
        return { ok: false, error: 'each: missing-or-invalid-targets (expected ' + contract.expectedTargets.join(',') + ')' };
      }
    }
  }
  return { ok: true, parsed };
}
/* ------------------- shell 节点：受限命令执行（超越文本第三步） ------------------- */

/**
 * 简易 argv 切分：支持单双引号；禁止 shell 元字符。
 * 命令不经过 shell，直接 spawn(argv[0], argv[1..])，因此不支持管道/重定向/变量展开。
 */
export function tokenizeCommand(command) {
  const s = String(command == null ? '' : command);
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
      throw new DagError('shell 命令禁止 shell 元字符（竖线、分号、与号、重定向、美元、反引号）：命令不经过 shell，请写成 argv 形式');
    }
    buf += ch;
    has = true;
  }
  if (quote) throw new DagError('shell 命令引号未闭合');
  if (has) argv.push(buf);
  if (argv.length === 0) throw new DagError('shell 命令为空');
  return argv;
}

/**
 * git 参数专项安检（P0-1）：复用 allowlist.js 的单一事实源 checkGitArgv，
 * 失败统一包装为 DagError 保持调用方兼容。
 */
export function checkGitCommand(argv) {
  try {
    return checkGitArgv(argv);
  } catch (err) {
    throw new DagError(err && err.message ? err.message : String(err));
  }
}

/** 命令安检：白名单（argv[0]）+ 黑名单 + 绝对路径锁死在本次 run 目录内。违反即抛错（该节点判 failed）。 */
export function checkShellCommand(command, opts) {
  const o = opts || {};
  const allow = Array.isArray(o.allow) && o.allow.length ? o.allow : SHELL_ALLOW;
  const runDirRaw = String(o.runDir || '');
  const runDir = runDirRaw ? resolvePath(runDirRaw) : '';
  const argv = tokenizeCommand(command);
  const bin = argv[0];
  const cut = bin.lastIndexOf('/');
  const base = cut >= 0 ? bin.slice(cut + 1) : bin;
  // 黑名单先判：即使调用方用 opts.allow 放宽了白名单，解释器与壳也进不来。
  if (SHELL_DENY.includes(base)) throw new DagError('shell 命令被拒绝（危险或可绕过白名单）：' + base);
  if (!allow.includes(base)) throw new DagError('shell 命令不在白名单里：' + base + '（允许：' + allow.join(' ') + '）');
  if (bin.indexOf('/') >= 0 || bin.indexOf('\\') >= 0) throw new DagError('shell 可执行文件必须走 PATH，不接受路径：' + bin);
  if (base === 'git') checkGitCommand(argv);
  const root = runDir && !runDir.endsWith('/') ? runDir + '/' : runDir;
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.includes('..')) throw new DagError('shell 参数不允许 .. 路径：' + a);
    for (const cand of extractPathCandidates(a)) {
      if (cand === '') continue;
      if (cand === '~' || cand.startsWith('~/') || cand.startsWith('~\\') || /^[A-Za-z]:[\\/]/.test(cand)) {
        throw new DagError('shell 参数不允许家目录或盘符路径：' + a);
      }
      if (cand.charAt(0) === '/') {
        if (!root) {
          throw new DagError('shell 参数不允许绝对路径（未提供运行沙箱目录）：' + a);
        }
        const abs = resolvePath(cand);
        if (!(abs === runDir || abs.startsWith(root))) {
          throw new DagError('shell 参数的绝对路径必须位于本次 run 的 artifacts 目录内：' + a);
        }
      }
    }
  }
  return argv;
}

/**
 * 清洗执行环境：剥掉所有疑似凭据的变量，其余照旧。
 *
 * 实现委托给 allowlist.js 的 scrubbedEnv —— shell 节点与 cmd_exitcode 必须用同一份
 * 去敏规则，否则一条路径剥得干净、另一条漏掉 cookie/session 这类变量。
 */
export function shellEnv(base) {
  return scrubbedEnv(base);
}

/** 执行已安检的 argv：cwd 固定、超时或取消即 SIGKILL、stdout/stderr 各自截断。 */
export function runShellCommand(argv, opts) {
  const o = opts || {};
  const timeoutMs = Number(o.timeoutMs) || LIMITS.timeoutShellMs;
  const NLC = String.fromCharCode(10);
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let child = null;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: o.cwd,
        env: shellEnv(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ exitCode: null, stdout: '', stderr: '', error: err && err.message ? err.message : String(err), code: 'SPAWN_FAILED', timedOut: false, killed: false, durationMs: Date.now() - startedAt });
      return;
    }
    const cap = LIMITS.shellOutMaxChars * 2;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killed = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* 忽略 */ } }, timeoutMs);
    const onAbort = () => { killed = true; try { child.kill('SIGKILL'); } catch { /* 忽略 */ } };
    if (o.signal) {
      if (o.signal.aborted) onAbort();
      else o.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (d) => { if (stdout.length < cap) stdout += String(d); });
    child.stderr.on('data', (d) => { if (stderr.length < cap) stderr += String(d); });
    child.on('error', (err) => { stderr += NLC + '[spawn error] ' + (err && err.message ? err.message : String(err)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (o.signal && o.signal.removeEventListener) o.signal.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, stdout, stderr, timedOut, killed, code: timedOut ? 'SHELL_TIMEOUT' : killed ? 'ABORTED' : null, durationMs: Date.now() - startedAt });
    });
  });
}

/** shell 节点入口：安检 → 执行 → 组装与 text 节点同形信封（下游照常吃 output）。 */
export async function executeShellNode(node, ctx) {
  const c = ctx || {};
  const startedAt = Date.now();
  const base = { nodeId: node.id, kind: 'shell', model: '(shell)', tokens: null, usage: null, command: node.command };
  try {
    let workDir = c.workDir;
    if (!workDir) {
      const paths = runPaths(c.runsRoot, c.runId);
      workDir = paths.artifactsDir;
    }
    await ensureDir(workDir);
    const argv = checkShellCommand(node.command, { runDir: workDir, allow: c.shellAllow });
    if (c.onEvent) c.onEvent({ type: 'shell-start', nodeId: node.id, command: node.command, argv });
    const res = await runShellCommand(argv, { cwd: workDir, timeoutMs: node.timeoutMs || LIMITS.timeoutShellMs, signal: c.signal });
    const NLC = String.fromCharCode(10);
    const stdout = String(res.stdout || '');
    const stderr = String(res.stderr || '');
    const okExit = res.exitCode === 0 && !res.timedOut && !res.killed;
    let output = headTail(stdout, LIMITS.shellOutMaxChars);
    if (stderr.trim()) {
      output += (output ? NLC + NLC : '') + '## stderr' + NLC + headTail(stderr, Math.floor(LIMITS.shellOutMaxChars / 2));
    }
    const envelope = {
      ...base,
      status: okExit ? 'ok' : 'failed',
      output,
      error: okExit ? null : (res.timedOut ? 'shell 超时（' + (node.timeoutMs || LIMITS.timeoutShellMs) + 'ms）已强制终止' : (res.killed ? 'shell 已被取消' : 'exit code ' + res.exitCode)),
      errorCode: okExit ? undefined : (res.code || 'SHELL_EXIT_' + res.exitCode),
      exitCode: res.exitCode,
      shellMeta: { exitCode: res.exitCode, timedOut: !!res.timedOut, killed: !!res.killed, durationMs: res.durationMs, stdoutChars: stdout.length, stderrChars: stderr.length },
      elapsed: Date.now() - startedAt,
      finishedAt: nowIso(),
    };
    if (c.onEvent) c.onEvent({ type: 'shell-done', nodeId: node.id, exitCode: res.exitCode, status: envelope.status });
    return envelope;
  } catch (err) {
    return {
      ...base,
      status: 'failed',
      output: '',
      error: err && err.message ? err.message : String(err),
      errorCode: (err && err.code) || 'SHELL_REJECTED',
      elapsed: Date.now() - startedAt,
      finishedAt: nowIso(),
    };
  }
}

export function normalizeNode(raw, i) {
  if (!raw || typeof raw !== 'object') throw new DagError('node #' + i + ' is not an object');
  const id = String(raw.id == null ? '' : raw.id).trim();
  if (!ID_RE.test(id)) {
    throw new DagError('node #' + i + ' has an illegal id "' + id + '" (1-64 chars of [A-Za-z0-9._-])');
  }
  const kind = String(raw.kind == null ? 'text' : raw.kind).trim();
  if (!KIND.has(kind)) throw new DagError('node "' + id + '": kind must be "text", "agent" or "shell", got "' + kind + '"');
  const command = kind === 'shell' ? String(raw.command == null ? '' : raw.command).trim() : '';
  if (kind === 'shell' && !command) throw new DagError('node "' + id + '": shell 节点必须给 command（一条非交互命令，不经 shell 执行）');
  const model = kind === 'shell' ? '(shell)' : String(raw.model == null ? '' : raw.model).trim();
  if (!model) throw new DagError('node "' + id + '": model is required');
  let prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
  if (kind === 'shell' && !prompt.trim()) prompt = command;
  if (!prompt.trim()) throw new DagError('node "' + id + '": prompt is required');
  const deps = Array.isArray(raw.deps) ? raw.deps.map((d) => String(d).trim()).filter(Boolean) : [];
  return {
    id,
    kind,
    model,
    prompt,
    deps,
    redundant: kind === 'shell' ? 1 : Math.max(1, Math.min(4, Number(raw.redundant == null ? 1 : raw.redundant) || 1)),
    judge: raw.judge ? String(raw.judge).trim() : null,
    timeoutMs: Number(raw.timeoutMs == null ? 0 : raw.timeoutMs) || undefined,
    retries: Number.isFinite(Number(raw.retries)) ? Math.max(0, Math.min(4, Number(raw.retries))) : undefined,
    maxUpstreamChars: Number(raw.maxUpstreamChars == null ? 0 : raw.maxUpstreamChars) || undefined,
    temperature: Number.isFinite(Number(raw.temperature)) ? Number(raw.temperature) : undefined,
    label: raw.label ? String(raw.label) : undefined,
    failover: kind === 'shell' ? false : raw.failover === false ? false : true,
    failoverMax: Number.isFinite(Number(raw.failoverMax)) ? Math.max(1, Math.min(8, Number(raw.failoverMax))) : undefined,
    failoverExclude: (kind !== 'shell' && Array.isArray(raw.failoverExclude))
      ? raw.failoverExclude.map((m) => String(m == null ? '' : m).trim()).filter(Boolean)
      : undefined,
    inlineUpstream: raw.inlineUpstream === true,
    noArtifact: raw.noArtifact === true,
    outputContract: kind === 'shell' ? null : normalizeContract(raw.outputContract, id),
    command: command || undefined,
  };
}

export function normalizeDag(raw) {
  if (!raw || typeof raw !== 'object') throw new DagError('dag must be an object with a nodes array');
  const list = Array.isArray(raw.nodes) ? raw.nodes : null;
  if (!list || list.length === 0) throw new DagError('dag.nodes must be a non-empty array');
  const nodes = list.map(normalizeNode);
  const seen = new Set();
  for (const n of nodes) {
    if (seen.has(n.id)) throw new DagError('duplicate node id "' + n.id + '"');
    seen.add(n.id);
  }
  for (const n of nodes) {
    for (const d of n.deps) {
      if (!seen.has(d)) throw new DagError('node "' + n.id + '" depends on unknown node "' + d + '"');
      if (d === n.id) throw new DagError('node "' + n.id + '" depends on itself');
    }
  }
  return { ...raw, nodes, concurrency: Number(raw.concurrency == null ? 0 : raw.concurrency) || LIMITS.concurrency };
}

/** 分层（Kahn）：同层可并发。有环 -> 抛错并指出涉环节点。 */
export function topoLayers(nodes) {
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  const children = new Map(nodes.map((n) => [n.id, []]));
  for (const n of nodes) {
    for (const d of n.deps) {
      indeg.set(n.id, indeg.get(n.id) + 1);
      children.get(d).push(n.id);
    }
  }
  const layers = [];
  let frontier = nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  let placed = 0;
  while (frontier.length > 0) {
    layers.push(frontier);
    placed += frontier.length;
    const next = [];
    for (const id of frontier) {
      for (const c of children.get(id)) {
        indeg.set(c, indeg.get(c) - 1);
        if (indeg.get(c) === 0) next.push(c);
      }
    }
    frontier = next;
  }
  if (placed !== nodes.length) {
    const stuck = nodes.filter((n) => indeg.get(n.id) > 0).map((n) => n.id);
    throw new DagError('dag has a cycle among: ' + stuck.join(', '));
  }
  return layers;
}

/** 该节点及其全部下游（--from 重跑用）。 */
export function descendantsOf(nodes, rootId) {
  const children = new Map(nodes.map((n) => [n.id, []]));
  for (const n of nodes) for (const d of n.deps) children.get(d).push(n.id);
  const out = new Set();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop();
    if (out.has(id)) continue;
    out.add(id);
    for (const c of children.get(id)) stack.push(c);
  }
  return out;
}

/* --------------------- 上游上下文拼装（Q18=B） --------------------- */

/** 截头保尾：保留开头与结尾，中段折叠成一行说明。 */
export function headTail(text, limit) {
  const s = String(text == null ? '' : text);
  if (s.length <= limit) return s;
  const keep = Math.floor(limit * 0.6);
  const tail = Math.max(0, limit - keep);
  return (
    s.slice(0, keep) +
    '\n\n…[中段 ' + (s.length - keep - tail) + ' 字已截断]…\n\n' +
    s.slice(s.length - tail)
  );
}

export function buildUpstreamBlock(node, outputs, opts) {
  const o = opts || {};
  const perNode = o.maxUpstreamChars || node.maxUpstreamChars || LIMITS.maxUpstreamChars;
  const total = o.maxTotalUpstreamChars || LIMITS.maxTotalUpstreamChars;
  const parts = [];
  for (const depId of node.deps) {
    const rec = outputs[depId];
    const body = rec && rec.status === 'ok' && typeof rec.output === 'string' ? rec.output : '';
    if (!body.trim()) {
      parts.push('## 上游 ' + depId + '\n（该节点没有产出可用内容' + (rec && rec.status ? '，状态 ' + rec.status : '') + '）');
      continue;
    }
    if (rec && rec.artifact && !node.inlineUpstream) {
      // 超长上游已存盘：只注入开头摘录 + 文件引用（P1/P3 共识的文件引用注入）
      const ref = rec.artifact;
      parts.push('## 上游 ' + depId + '\n' + headTail(body, o.artifactHeadChars || LIMITS.artifactHeadChars) +
        '\n\n[完整产物已存盘] file=' + ref.file + ' sha256=' + String(ref.sha256 || '').slice(0, 12) + ' bytes=' + ref.bytes +
        '（此处只注入摘录，完整内容在上面的文件里，需要时按路径读取）');
      continue;
    }
    parts.push('## 上游 ' + depId + '\n' + headTail(body, perNode));
  }
  let combined = parts.join('\n\n');
  if (combined.length > total) combined = headTail(combined, total) + '\n\n（上游总长超限，已截断）';
  return combined;
}

export function buildMessages(node, outputs, opts) {
  const system = DISCIPLINE + '\n' + DISCIPLINE_TAIL;
  const upstream = buildUpstreamBlock(node, outputs, opts);
  let task = node.prompt;
  if (node.outputContract) {
    const req = node.outputContract.required.map((k) => '- ' + k).join('\n');
    const anyPart = node.outputContract.requiredAny.length > 0
      ? '\n以下键至少出现一个：' + node.outputContract.requiredAny.join('、')
      : '';
    const eachPart = node.outputContract.each
      ? '\n数组字段 ' + node.outputContract.each.key + ' 的每一项都必须包含以下非空键：' + node.outputContract.each.required.join(', ')
      : '';
    const targetPart = (Array.isArray(node.outputContract.expectedTargets) && node.outputContract.expectedTargets.length > 0)
      ? '\n且必须覆盖全部目标：' + node.outputContract.expectedTargets.join('、')
      : '';
    task += '\n\n## 输出格式契约（必须遵守）\n' +
      '只输出一个 JSON 对象，不要输出任何其它文字、解释或代码围栏。\n' +
      '必须包含以下键（值非空）：\n' + req + anyPart + eachPart + targetPart;
  }
  const user = (upstream ? upstream + '\n\n---\n\n' : '') + '## 你的任务\n' + task;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/* ---------------------- judge（Q24=A：单行 SELECTED） ---------------------- */

export function parseSelected(text) {
  const m = /SELECTED\s*[:：]\s*(\d+)/i.exec(String(text == null ? '' : text));
  if (!m) return null;
  const k = Number(m[1]);
  return Number.isInteger(k) && k >= 1 ? k : null;
}

export const JUDGE_PREFERENCE = [
  'trae-cn/glm-5.4',
  'codebuddy-cn/glm-5.4',
  'trae-cn/glm-5.3',
  'codebuddy-cn/glm-5.3',
  'trae-cn/kimi-k3.1-pro',
  'codebuddy-cn/kimi-k3.1-pro',
  'trae-cn/deepseek-v4.1-flash',
];

export function pickJudge(pool, explicit) {
  if (explicit) return explicit;
  const set = new Set(pool || []);
  for (const m of JUDGE_PREFERENCE) if (set.has(m)) return m;
  return (pool || [])[0] || null;
}

/**
 * failover：按「同厂商优先 + 池序」生成备选模型清单。
 * 排除主模型与 exclude 中的在场模型、去重，上限 max（默认 LIMITS.failoverMax，1-8 夹紧）。
 */
export function failoverCandidates(model, pool, max, exclude) {
  const cap = Math.max(1, Math.min(8, Number(max) || LIMITS.failoverMax));
  const prefix = String(model || '').split('/')[0];
  const seen = new Set([model]);
  if (Array.isArray(exclude)) {
    for (const ex of exclude) {
      if (ex) seen.add(ex);
    }
  }
  const sameVendor = [];
  const others = [];
  for (const m of pool || []) {
    if (!m || seen.has(m)) continue;
    seen.add(m);
    if (prefix && String(m).startsWith(prefix + '/')) sameVendor.push(m);
    else others.push(m);
  }
  return sameVendor.concat(others).slice(0, cap);
}

/** 兼容 OpenAI 原生 usage 与 DSH TokenUsage 两种形状。 */
function extractUsage(usage) {
  if (!usage || typeof usage !== 'object') return { prompt: 0, completion: 0, total: 0, hasAny: false };
  const p = Number(usage.prompt_tokens !== undefined ? usage.prompt_tokens : usage.inputTokens) || 0;
  const c = Number(usage.completion_tokens !== undefined ? usage.completion_tokens : usage.outputTokens) || 0;
  const cache = (Number(usage.cacheReadTokens) || 0) + (Number(usage.cacheWriteTokens) || 0);
  const direct = Number(usage.total_tokens !== undefined ? usage.total_tokens : usage.totalTokens);
  const total = (Number.isFinite(direct) && direct > 0) ? direct : (p + c + cache);
  return { prompt: p, completion: c, total, hasAny: total > 0 || p > 0 || c > 0 };
}

/* --------------------- 预算（Q13=C：超预估 50% 停） --------------------- */

export function estimateCalls(dag) {
  let calls = 0;
  for (const n of dag.nodes) {
    if (n.kind === 'shell') continue;
    calls += n.redundant + (n.redundant > 1 ? 1 : 0);
  }
  return calls;
}

function nowIso() {
  return new Date().toISOString();
}

async function sleep(ms, signal) {
  if (signal && signal.aborted) throw new DagError('aborted', { code: 'ABORTED' });
  await new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DagError('aborted', { code: 'ABORTED' }));
    };
    if (signal && signal.addEventListener) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/* ------------------------------ 执行区 ------------------------------ */

/**
 * 跑一个节点（含冗余与 judge），返回产物信封。
 * deps: { gateway, runAgent, onEvent, signal, pool, budget }
 */
export async function executeNode(node, messages, deps) {
  const gateway = deps.gateway;
  const runAgent = deps.runAgent;
  const onEvent = deps.onEvent;
  const signal = deps.signal;
  const budget = deps.budget;
  const timeoutMs = node.timeoutMs || (node.kind === 'agent' ? LIMITS.timeoutAgentMs : LIMITS.timeoutTextMs);
  const retries = node.retries == null ? LIMITS.retries : node.retries;
  const redundant = node.redundant || 1;
  const started = Date.now();
  const calls = [];

  const invoke = async (model, promptMessages, temperature) => {
    if (node.kind === 'agent') {
      if (typeof runAgent !== 'function') {
        throw new DagError('agent node requires the host agent runner, which is unavailable', { code: 'NO_AGENT_RUNNER' });
      }
      return runAgent({ node, model, messages: promptMessages, timeoutMs, signal });
    }
    return gateway.complete({ model, messages: promptMessages, timeoutMs, signal, temperature });
  };

  const attemptOnce = async (tag, promptMessages, temperature, model) => {
    const useModel = model || node.model;
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (signal && signal.aborted) throw new DagError('aborted', { code: 'ABORTED' });
      budget.charge(node.id);
      if (onEvent) onEvent({ type: 'call-start', nodeId: node.id, model: useModel, attempt: attempt + 1, tag });
      try {
        const result = await invoke(useModel, promptMessages, temperature);
        calls.push({ model: result && result.model ? result.model : useModel, tag, usage: (result && result.usage) || null, elapsed: result && result.elapsed });
        if (budget && typeof budget.account === 'function') budget.account(result && result.usage);
        if (onEvent) onEvent({ type: 'call-done', nodeId: node.id, model: useModel, attempt: attempt + 1, tag, elapsed: result && result.elapsed });
        return result;
      } catch (err) {
        lastErr = err;
        if (onEvent) onEvent({ type: 'call-error', nodeId: node.id, model: useModel, attempt: attempt + 1, tag, error: err && err.message ? err.message : String(err) });
        const retryable = isRetryable(err);
        const aborted = (err && err.code === 'ABORTED') || (signal && signal.aborted) || (err && err.code === 'BUDGET') || (err && err.code === 'TOKEN_BUDGET');
        if (aborted || attempt === retries || !retryable) break;
        const backoff = LIMITS.backoffMs[Math.min(attempt, LIMITS.backoffMs.length - 1)];
        if (onEvent) onEvent({ type: 'retry-wait', nodeId: node.id, ms: backoff, attempt: attempt + 1 });
        await sleep(backoff, signal);
      }
    }
    throw lastErr || new DagError('unknown failure', { code: 'UNKNOWN' });
  };

  const NO_SWITCH = new Set(['ABORTED', 'BUDGET', 'TOKEN_BUDGET', 'NO_AGENT_RUNNER']);
  const failoverMax = node.failoverMax || LIMITS.failoverMax;
  const hasText = (r) => r && typeof r.text === 'string' && r.text.trim().length > 0;
  // Q-contract：契约不满足按「未完成」处理，与空产出同语义触发 failover。
  const contractOk = (r) => {
    if (!node.outputContract) return true;
    const chk = contractCheck(node.outputContract, r && r.text);
    if (!chk.ok && r) r.contractError = chk.error;
    return chk.ok;
  };
  const completed = (r) => hasText(r) && contractOk(r);

  /**
   * Q-failover：主模型重试耗尽仍失败、或返回空产出时，按「同厂商优先 + 池序」
   * 自动换备选模型重试。ABORTED / BUDGET / NO_AGENT_RUNNER 不切换，直接上抛；
   * agent 节点不降级（宿主 runAgent 自行决定模型）；node.failover=false 关闭。
   */
  const runWithFailover = async (tag, promptMessages, temperature) => {
    const tried = [];
    if (node.failover === false || node.kind !== 'text') {
      return { r: await attemptOnce(tag, promptMessages, temperature), tried };
    }
    let r = null;
    try {
      r = await attemptOnce(tag, promptMessages, temperature);
      if (completed(r)) return { r, tried };
      tried.push({ model: node.model, error: r && r.contractError ? 'CONTRACT_VIOLATION（契约不满足）: ' + r.contractError : 'EMPTY_OUTPUT（空产出按未完成任务处理）' });
    } catch (err) {
      if (NO_SWITCH.has(err && err.code)) {
        if (tried.length > 0 && err && !err.failoverTried) err.failoverTried = tried;
        throw err;
      }
      tried.push({ model: node.model, error: err && err.message ? err.message : String(err) });
    }
    for (const m of failoverCandidates(node.model, deps.pool, failoverMax, node.failoverExclude)) {
      if (signal && signal.aborted) throw new DagError('aborted', { code: 'ABORTED' });
      if (onEvent) onEvent({ type: 'model-failover', nodeId: node.id, from: tried[tried.length - 1].model, to: m, triedCount: tried.length });
      try {
        r = await attemptOnce(tag + ':fo:' + m, promptMessages, temperature, m);
        if (completed(r)) return { r, tried };
        tried.push({ model: m, error: r && r.contractError ? 'CONTRACT_VIOLATION（契约不满足）: ' + r.contractError : 'EMPTY_OUTPUT（空产出按未完成任务处理）' });
      } catch (err) {
        if (NO_SWITCH.has(err && err.code)) {
        if (tried.length > 0 && err && !err.failoverTried) err.failoverTried = tried;
        throw err;
      }
        tried.push({ model: m, error: err && err.message ? err.message : String(err) });
      }
    }
    const last = tried[tried.length - 1] || { model: node.model, error: 'unknown' };
    throw new DagError('failover exhausted: ' + tried.length + ' 个模型均未完成（最后一个 ' + last.model + '：' + last.error + '）', { code: 'FAILOVER_EXHAUSTED', failoverTried: tried });
  };

  const settle = (envelope) => ({ ...envelope, nodeId: node.id, elapsed: Date.now() - started, calls });

  if (redundant === 1) {
    try {
      const { r, tried } = await runWithFailover('primary', messages, node.temperature);
      const u = extractUsage(r && r.usage);
      return settle({
        status: 'ok',
        kind: node.kind,
        model: (r && r.model) || node.model,
        tokens: u.hasAny ? u.total : null,
        usage: (r && r.usage) || null,
        output: (r && r.text) || '',
        error: null,
        contract: node.outputContract ? { ok: true, required: node.outputContract.required, requiredAny: node.outputContract.requiredAny } : undefined,
        failover: tried.length > 0 ? { from: node.model, used: (r && r.model) || node.model, switched: true, tried } : undefined,
        finishedAt: nowIso(),
      });
    } catch (err) {
      return settle({
        status: 'failed',
        kind: node.kind,
        model: node.model,
        tokens: null,
        usage: null,
        output: '',
        error: err && err.message ? err.message : String(err),
        errorCode: err && err.status ? 'HTTP_' + err.status : (err && err.code) || 'ERROR',
        failover: err && Array.isArray(err.failoverTried) ? { from: node.model, exhausted: true, tried: err.failoverTried } : undefined,
        finishedAt: nowIso(),
      });
    }
  }

  if (onEvent) onEvent({ type: 'redundant-start', nodeId: node.id, n: redundant });
  const settled = await Promise.allSettled(
    Array.from({ length: redundant }, (_, i) => attemptOnce('cand-' + (i + 1), messages, node.temperature)),
  );
  const okCands = [];
  const errs = [];
  let fatalErr = null;
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled' && hasText(s.value)) {
      if (node.outputContract) {
        const chk = contractCheck(node.outputContract, s.value.text);
        if (!chk.ok) {
          errs.push('candidate ' + (i + 1) + ' CONTRACT_VIOLATION: ' + chk.error);
          return;
        }
      }
      okCands.push({ k: i + 1, text: s.value.text, model: s.value.model, usage: s.value.usage });
    } else if (s.status === 'rejected') {
      const reason = s.reason;
      if (!fatalErr && (NO_SWITCH.has(reason && reason.code) || (signal && signal.aborted))) {
        fatalErr = reason || new DagError('aborted', { code: 'ABORTED' });
      }
      errs.push(reason && reason.message ? reason.message : String(reason));
    } else {
      errs.push('empty');
    }
  });

  if (fatalErr) {
    return settle({
      status: 'failed',
      kind: node.kind,
      model: node.model,
      tokens: null,
      usage: null,
      output: '',
      error: fatalErr && fatalErr.message ? fatalErr.message : String(fatalErr),
      errorCode: (fatalErr && fatalErr.code) || 'ABORTED',
      finishedAt: nowIso(),
    });
  }

  if (okCands.length === 0) {
    return settle({
      status: 'failed',
      kind: node.kind,
      model: node.model,
      tokens: null,
      usage: null,
      output: '',
      error: 'all ' + redundant + ' redundant attempts failed: ' + errs.join(' | '),
      errorCode: 'REDUNDANT_ALL_FAILED',
      finishedAt: nowIso(),
    });
  }
  if (okCands.length === 1) {
    const only = okCands[0];
    const u = extractUsage(only.usage);
    return settle({
      status: 'ok',
      kind: node.kind,
      model: only.model || node.model,
      tokens: u.hasAny ? u.total : null,
      usage: only.usage || null,
      output: only.text,
      error: null,
      redundant: { n: redundant, ok: 1, judge: 'skipped-single-candidate' },
      finishedAt: nowIso(),
    });
  }

  const judgeModel = pickJudge(deps.pool || [], node.judge);
  const judgeMessages = [
    { role: 'system', content: '你是裁判。只输出一行，格式为 SELECTED: <编号>，不要输出任何其它内容。' },
    {
      role: 'user',
      content:
        '任务要求：\n' + node.prompt +
        '\n\n下面是 ' + okCands.length + ' 份候选产出，请选出最符合要求、可直接交付的一份。\n\n' +
        okCands.map((c) => '### 候选 ' + c.k + '\n' + headTail(c.text, 6000)).join('\n\n'),
    },
  ];
  let judgeText = '';
  let judgeFailed = false;
  let judgeUsage = null;
  let selected = null;
  try {
    budget.charge(node.id);
    const jr = await invoke(judgeModel, judgeMessages, 0);
    judgeText = (jr && jr.text) || '';
    judgeUsage = (jr && jr.usage) || null;
    selected = parseSelected(judgeText);
    calls.push({ model: judgeModel, tag: 'judge', usage: jr && jr.usage, elapsed: jr && jr.elapsed });
    if (budget && typeof budget.account === 'function') budget.account(jr && jr.usage);
  } catch (err) {
    if (err && (err.code === 'TOKEN_BUDGET' || err.code === 'BUDGET' || err.code === 'ABORTED')) {
      return settle({
        status: 'failed',
        kind: node.kind,
        model: node.model,
        tokens: null,
        usage: null,
        output: '',
        error: err && err.message ? err.message : String(err),
        errorCode: err.code,
        finishedAt: nowIso(),
      });
    }
    judgeFailed = true;
    judgeText = 'judge error: ' + (err && err.message ? err.message : String(err));
    selected = null;
  }
  let chosen = null;
  if (selected !== null) chosen = okCands.find((c) => c.k === selected) || null;
  if (!chosen) {
    judgeFailed = true;
    chosen = okCands[0];
  }
  let tokens = 0;
  for (const c of okCands) tokens += extractUsage(c.usage).total;
  tokens += extractUsage(judgeUsage).total;
  return settle({
    status: 'ok',
    kind: node.kind,
    model: chosen.model || node.model,
    tokens: tokens || null,
    usage: chosen.usage || null,
    output: chosen.text,
    error: null,
    redundant: {
      n: redundant,
      ok: okCands.length,
      judge: judgeModel,
      judgeRaw: judgeText.slice(0, 500),
      selected: chosen.k,
      judge_failed: judgeFailed,
    },
    finishedAt: nowIso(),
  });
}

/* ------------------------------ 主入口 ------------------------------ */

/**
 * options: { dag, gateway, runsRoot, runId, runAgent?, pool?, only?, from?,
 *            reuseOutputs?, onEvent?, signal?, concurrency? }
 */
export async function runDag(options) {
  const dag = normalizeDag(options.dag);
  const gateway = options.gateway;
  const runsRoot = options.runsRoot;
  const runId = options.runId;
  const runAgent = options.runAgent;
  const pool = options.pool || [];
  const onEvent = options.onEvent;
  const signal = options.signal;
  const only = options.only || null;
  const from = options.from || null;
  const reuseOutputs = options.reuseOutputs || null;

  const nodes = dag.nodes;
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const layers = topoLayers(nodes);
  const concurrency = options.concurrency || dag.concurrency || LIMITS.concurrency;
  const paths = runPaths(runsRoot, runId);

  let targets;
  if (only) {
    const want = new Set(only);
    for (const id of want) {
      if (!nodes.some((n) => n.id === id)) throw new DagError('--only references unknown node "' + id + '"');
    }
    targets = want;
  } else if (from) {
    if (!nodes.some((n) => n.id === from)) throw new DagError('--from references unknown node "' + from + '"');
    targets = descendantsOf(nodes, from);
  } else {
    targets = new Set(nodes.map((n) => n.id));
  }

  const outputs = { ...(reuseOutputs || {}) };
  const estimate = estimateCalls(dag);
  const failoverHeadroom = nodes.reduce((acc, n) => {
    if (!targets.has(n.id) || n.kind !== 'text' || n.redundant > 1 || n.failover === false) return acc;
    return acc + (n.failoverMax || LIMITS.failoverMax);
  }, 0);
  const budget = {
    spent: 0,
    limit: Math.ceil(estimate * LIMITS.budgetSlack) + failoverHeadroom,
    maxTokens: options.maxTokens != null ? options.maxTokens : (LIMITS.maxTotalTokens != null ? LIMITS.maxTotalTokens : null),
    tokens: { prompt: 0, completion: 0, total: 0 },
    charge() {
      this.spent += 1;
      if (this.spent > this.limit) {
        throw new DagError(
          'budget exceeded: ' + this.spent + ' calls > limit ' + this.limit + ' (estimate ' + estimate + ' x ' + LIMITS.budgetSlack + ')',
          { code: 'BUDGET' },
        );
      }
    },
    account(usage) {
      const u = extractUsage(usage);
      if (!u.hasAny) return;
      this.tokens.prompt += u.prompt;
      this.tokens.completion += u.completion;
      this.tokens.total += u.total;
      if (this.maxTokens != null && this.tokens.total > this.maxTokens) {
        throw new DagError('token budget exceeded: ' + this.tokens.total + ' tokens > limit ' + this.maxTokens, { code: 'TOKEN_BUDGET' });
      }
    },
  };

  const startedAt = Date.now();
  const maxWallClockMs = options.maxWallClockMs != null ? options.maxWallClockMs : LIMITS.maxWallClockMs;
  await writeManifest(paths, {
    runId,
    task: dag.task || null,
    createdAt: nowIso(),
    status: 'running',
    runsRoot,
    dag: {
      task: dag.task || null,
      concurrency,
      nodes: nodes.map((n) => ({
        id: n.id, kind: n.kind, model: n.model, deps: n.deps,
        redundant: n.redundant, judge: n.judge || null, label: n.label || null, command: n.command || null,
      })),
    },
    pool,
    estimate: { calls: estimate, limit: budget.limit, failoverHeadroom },
    layers,
    targets: Array.from(targets),
  });
  await writePool(paths, pool).catch(() => {});

  const emit = (ev) => {
    if (onEvent) {
      try { onEvent(ev); } catch { /* 进度回调不得影响执行 */ }
    }
  };

  const result = {
    runId,
    startedAt: nowIso(),
    finishedAt: null,
    nodes: {},
    layers,
    estimate: { calls: estimate, limit: budget.limit, failoverHeadroom },
    spent: 0,
    ok: 0,
    failed: 0,
    skipped: 0,
    aborted: null,
  };

  emit({ type: 'run-start', runId, targets: Array.from(targets), layers, estimate });

  outer: for (const layer of layers) {
    const active = layer.filter((id) => targets.has(id));
    if (active.length === 0) continue;
    emit({ type: 'layer-start', layer: active });

    let cursor = 0;
    let layerStop = null;
    const workerCount = Math.min(concurrency, active.length);
    const workers = [];
    for (let w = 0; w < workerCount; w += 1) {
      workers.push((async () => {
        while (!layerStop && cursor < active.length) {
          if (maxWallClockMs && Date.now() - startedAt > maxWallClockMs) {
            layerStop = 'wallclock';
            return 'wallclock';
          }
          const id = active[cursor];
          cursor += 1;
          const node = nodeById.get(id);
          emit({ type: 'node-start', nodeId: id, model: node.model, kind: node.kind });
          const messages = node.kind === 'shell' ? null : buildMessages(node, outputs, {});
          let envelope;
          try {
            envelope = node.kind === 'shell'
              ? await executeShellNode(node, { runsRoot, runId, onEvent: emit, signal })
              : await executeNode(node, messages, { gateway, runAgent, onEvent: emit, signal, pool, budget });
          } catch (err) {
            const code = err && err.code;
            envelope = {
              status: 'failed',
              nodeId: id,
              kind: node.kind,
              model: node.model,
              output: '',
              error: err && err.message ? err.message : String(err),
              errorCode: code || 'ERROR',
              finishedAt: nowIso(),
            };
            if (code === 'BUDGET' || code === 'TOKEN_BUDGET' || code === 'ABORTED' || (signal && signal.aborted)) {
              // 预算/取消：不写产物，交给下面的终止逻辑
              emit({ type: 'node-failed', nodeId: id, error: envelope.error });
              result.failed += 1;
              result.nodes[id] = envelope;
              await writeNodeOutput(runsRoot, runId, id, envelope);
              const reason = code === 'BUDGET' ? 'budget' : code === 'TOKEN_BUDGET' ? 'tokenbudget' : 'cancelled';
              layerStop = reason;
              return reason;
            }
          }
          if (envelope.status === 'ok' && !node.noArtifact && typeof envelope.output === 'string' && envelope.output.length >= LIMITS.artifactThreshold) {
            try {
              envelope.artifact = await writeArtifact(runsRoot, runId, id, envelope.output);
              emit({ type: 'node-artifact', nodeId: id, file: envelope.artifact.file, bytes: envelope.artifact.bytes });
            } catch { /* 产物存盘失败不阻断主流程 */ }
          }
          envelope = { ...envelope, nodeId: id, prompt: node.prompt, deps: node.deps, task: dag.task || null };
          outputs[id] = envelope;
          await writeNodeOutput(runsRoot, runId, id, envelope);
          result.nodes[id] = envelope;
          if (envelope.status !== 'ok' && (envelope.errorCode === 'BUDGET' || envelope.errorCode === 'TOKEN_BUDGET' || envelope.errorCode === 'ABORTED')) {
            result.failed += 1;
            emit({ type: 'node-failed', nodeId: id, error: envelope.error });
            const reason = envelope.errorCode === 'BUDGET' ? 'budget' : envelope.errorCode === 'TOKEN_BUDGET' ? 'tokenbudget' : 'cancelled';
            layerStop = reason;
            return reason;
          }
          if (envelope.status === 'ok') {
            result.ok += 1;
            emit({ type: 'node-done', nodeId: id });
          } else {
            result.failed += 1;
            emit({ type: 'node-failed', nodeId: id, error: envelope.error });
          }
        }
        return null;
      })());
    }

    const stops = await Promise.all(workers);
    const stop = stops.find(Boolean) || layerStop;
    if (stop) {
      result.aborted = stop;
      emit({ type: 'run-aborted', reason: stop });
      break outer;
    }
    emit({ type: 'layer-done', layer: active });
  }

  for (const n of nodes) {
    if (!targets.has(n.id)) {
      result.skipped += 1;
      if (outputs[n.id]) result.nodes[n.id] = outputs[n.id];
    } else if (!result.nodes[n.id] && outputs[n.id]) {
      result.nodes[n.id] = outputs[n.id];
    }
  }

  result.finishedAt = nowIso();
  result.spent = budget.spent;
  result.tokens = budget.tokens;
  result.maxTokens = budget.maxTokens;
  result.durationMs = Date.now() - startedAt;
  result.status = result.aborted
    ? (result.aborted === 'budget' ? 'stopped-budget' : result.aborted === 'tokenbudget' ? 'stopped-tokenbudget' : result.aborted === 'wallclock' ? 'stopped-wallclock' : 'cancelled')
    : (result.failed > 0 ? 'done-with-failures' : 'done');

  await updateManifest(runsRoot, runId, {
    status: result.status,
    finishedAt: result.finishedAt,
    durationMs: result.durationMs,
    spent: result.spent,
    tokens: result.tokens,
    counts: { ok: result.ok, failed: result.failed, skipped: result.skipped },
    aborted: result.aborted,
    runsRoot,
  });
  await writeSummary(paths, renderSummary(result, dag));
  emit({ type: 'run-done', status: result.status });
  return result;
}

/* ---------------------------- 汇总渲染 ---------------------------- */

export function renderSummary(result, dag) {
  const label = (id) => {
    const n = dag.nodes.find((x) => x.id === id);
    return n && n.label ? n.label + ' (' + id + ')' : id;
  };
  const lines = [];
  lines.push('# DAG 运行 ' + result.runId);
  if (dag.task) lines.push('', '> ' + dag.task);
  lines.push('');
  lines.push('| 节点 | 状态 | 模型 | tokens | 耗时 |');
  lines.push('|---|---|---|---|---|');
  for (const layer of result.layers) {
    for (const id of layer) {
      const rec = result.nodes[id];
      if (!rec) continue;
      const icon = rec.status === 'ok' ? '✅' : rec.status === 'skipped' ? '⏭' : '❌';
      const tok = rec.tokens == null ? '—' : rec.tokens;
      const el = typeof rec.elapsed === 'number' ? (rec.elapsed / 1000).toFixed(1) + 's' : '—';
      lines.push('| ' + label(id) + ' | ' + icon + ' ' + rec.status + ' | ' + (rec.model || '—') + ' | ' + tok + ' | ' + el + ' |');
    }
  }
  lines.push('');
  lines.push(
    '总计：' + result.ok + ' 成功 / ' + result.failed + ' 失败 / ' + result.skipped + ' 跳过；' +
    '调用 ' + result.spent + ' 次（预估上限 ' + (result.estimate && result.estimate.limit != null ? result.estimate.limit : Math.ceil(estimateCalls(dag) * LIMITS.budgetSlack)) + '）；' +
    'token ' + (result.tokens ? result.tokens.total : 0) + (result.maxTokens ? '/' + result.maxTokens : '') + '；' +
    '墙钟 ' + (result.durationMs / 1000).toFixed(1) + 's；状态 ' + result.status,
  );
  const shells = Object.keys(result.nodes).map((k) => result.nodes[k]).filter((n) => n.kind === 'shell');
  if (shells.length > 0) {
    lines.push('', '## shell 节点（已执行的命令，可审计）', '');
    for (const sh of shells) {
      const meta = sh.shellMeta ? '（exit ' + sh.shellMeta.exitCode + '，' + sh.shellMeta.durationMs + 'ms）' : '';
      lines.push('- ' + sh.nodeId + '：「' + String(sh.command || '') + '」→ ' + (sh.status === 'ok' ? 'ok' : 'failed') + meta);
    }
  }
  const failures = Object.keys(result.nodes).map((k) => result.nodes[k]).filter((n) => n.status === 'failed');
  if (failures.length > 0) {
    lines.push('', '## 失败节点（未被降级掩盖）', '');
    for (const f of failures) lines.push('- ' + f.nodeId + '：' + (f.error || 'unknown'));
  }
  return lines.join('\n') + '\n';
}
