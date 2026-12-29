/**
 * dsh-dag-fanout / checks.js
 *
 * dag_work 的契约校验桥：优先复用 dsh-team-hardening/lib/contract.js 的 runChecks
 * （行为语义完全一致，不复制一份会漂移的实现）；该插件缺席时退回到本文件里的
 * 内置实现（同样 5 类检查 + 路径逃逸防护），保证 dag_work 单插件也能跑。
 *
 * 返回结构与 team-hardening 对齐：{ root, results, unmet, passed, checks }，
 * 其中 passed 要求 results.length > 0 且 unmet === 0。
 */
import { spawn } from 'node:child_process';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dshHome } from './store.js';
import { realpathInsideSandbox } from './fsutil.js';
import { checkCommandArgv, scrubbedEnv, inspectCommandArgv, execAllowed, extractPathCandidates } from './allowlist.js';

const MAX_OUTPUT = 4096;
const MAX_PATTERN_LENGTH = 200;
const MAX_REGEX_INPUT = 1024 * 1024;

/* ------------------------- json_schema 校验的动态加载（任务3） -------------------------
 * dsh-tools 不再静态 import：干净 clone（无 node_modules）时模块链接期不会炸。
 * 优先 @deepseek-ai/dsh-tools 的 validateJsonSchemaValue；缺席时退到内置轻量实现
 * validateSchemaLite（type / required / properties / items / enum / const / 长度与
 * 数值边界；未知关键字宽松忽略）。两者口径一致：返回违规数组，空 = 通过。
 */
let dshToolsValidator = null;
let dshToolsResolved = false;

async function resolveValidator() {
  if (dshToolsResolved) return dshToolsValidator;
  dshToolsResolved = true;
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (mod && typeof mod.validateJsonSchemaValue === 'function') dshToolsValidator = mod.validateJsonSchemaValue;
  } catch { /* 干净 clone：无 dsh-tools，走内置兜底 */ }
  return dshToolsValidator;
}

/** 内置轻量 JSON Schema 校验（dsh-tools 缺席时的兜底）。返回违规字符串数组。 */
export function validateSchemaLite(schema, value, path) {
  const out = [];
  const node = (schema && typeof schema === 'object' && !Array.isArray(schema)) ? schema : {};
  const at = path == null || path === '' ? 'value' : String(path);
  const type = Object.hasOwn(node, 'type') ? node.type : undefined;
  if (type !== undefined) {
    const t = Array.isArray(type) ? type : [type];
    const okType = t.some((x) => {
      switch (String(x)) {
        case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
        case 'array': return Array.isArray(value);
        case 'string': return typeof value === 'string';
        case 'number': return typeof value === 'number' && Number.isFinite(value);
        case 'integer': return typeof value === 'number' && Number.isInteger(value);
        case 'boolean': return typeof value === 'boolean';
        case 'null': return value === null;
        default: return false;
      }
    });
    if (!okType) out.push('"' + at + '" must be of type ' + t.join('|'));
  }
  if (Array.isArray(node.required) && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of node.required) {
      if (!Object.hasOwn(value, key)) out.push('"' + at + '" must have required property "' + key + '"');
    }
  }
  if (node.enum !== undefined && !node.enum.includes(value)) {
    out.push('"' + at + '" must be one of ' + JSON.stringify(node.enum));
  }
  if (Object.hasOwn(node, 'const') && value !== node.const) {
    out.push('"' + at + '" must be ' + JSON.stringify(node.const));
  }
  if (typeof value === 'string') {
    if (node.minLength !== undefined && value.length < node.minLength) out.push('"' + at + '" must have length >= ' + node.minLength);
    if (node.maxLength !== undefined && value.length > node.maxLength) out.push('"' + at + '" must have length <= ' + node.maxLength);
  }
  if (typeof value === 'number') {
    if (node.minimum !== undefined && value < node.minimum) out.push('"' + at + '" must be >= ' + node.minimum);
    if (node.maximum !== undefined && value > node.maximum) out.push('"' + at + '" must be <= ' + node.maximum);
  }
  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) out.push('"' + at + '" must have >= ' + node.minItems + ' items');
    if (node.maxItems !== undefined && value.length > node.maxItems) out.push('"' + at + '" must have <= ' + node.maxItems + ' items');
    if (node.items && typeof node.items === 'object') {
      value.forEach((v, i) => { out.push(...validateSchemaLite(node.items, v, at + '[' + i + ']')); });
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && node.properties && typeof node.properties === 'object') {
    for (const key of Object.keys(node.properties)) {
      if (Object.hasOwn(value, key)) out.push(...validateSchemaLite(node.properties[key], value[key], at + '.' + key));
    }
  }
  return out;
}

/** json_schema 校验入口：dsh-tools 在场用真实现，缺席用内置兜底。返回违规数组。 */
async function validateJsonSchema(schema, value) {
  const fn = await resolveValidator();
  if (fn) return fn(schema, value, 'value');
  return validateSchemaLite(schema, value, 'value');
}

/*
 * ------------------------- cmd_exitcode 的命令安检（P0-2） -------------------------
 *
 * 三档白名单表与 git/元字符规则统一放在 lib/allowlist.js（单一事实源，与 shell 节点共用）。
 * 这里 re-export 一次，保持既有 `import { checkCommandArgv } from './checks.js'` 不失效。
 */
export {
  SHELL_METACHARS,
  CHECK_READONLY_BINS,
  CHECK_EXEC_BINS,
  CHECK_DENY_BINS,
  execAllowed,
  inspectCommandArgv,
  checkCommandArgv,
  scrubbedEnv,
} from './allowlist.js';

function describe(err) {
  if (err == null) return 'unknown error';
  const code = err.code ? '[' + err.code + '] ' : '';
  return code + (err.message || String(err));
}

/** team-hardening 的契约模块候选位置（env 可覆盖，便于测试与多 profile 部署）。 */
export function contractModuleCandidates() {
  const out = [];
  const env = process.env.DSH_TEAM_HARDENING_CONTRACT;
  if (env && String(env).trim() !== '') out.push(resolve(String(env)));
  out.push(join(dshHome(), '.dsh', 'profiles', 'web', 'plugins', 'dsh-team-hardening', 'lib', 'contract.js'));
  return out;
}

let cached = null;

function precheckExternalContract(contract, defaultRoot) {
  const c = contract && typeof contract === 'object' ? contract : {};
  const checks = Array.isArray(c.checks) ? c.checks : [];
  for (const chk of checks) {
    if (!chk || typeof chk !== 'object') continue;
    if (String(chk.kind == null ? '' : chk.kind) !== 'cmd_exitcode') continue;
    const rawArgv = Array.isArray(chk.command) ? chk.command : [];
    checkCommandArgv(rawArgv, { contract: c, root: defaultRoot });
  }
}

/** 取一个可用的 runChecks 实现：优先 team-hardening（前置本地白名单安检），其次内置。结果按进程缓存。 */
export async function loadChecker() {
  if (cached !== null) return cached;
  for (const file of contractModuleCandidates()) {
    try {
      const mod = await import(pathToFileURL(file).href);
      if (mod && typeof mod.runChecks === 'function') {
        const extRunChecks = mod.runChecks;
        const wrapped = async (contract, defaultRoot) => {
          const root = resolve(defaultRoot == null || defaultRoot === '' ? process.cwd() : String(defaultRoot));
          try {
            precheckExternalContract(contract, root);
          } catch {
            // 外部实现未必同步了最新 allowlist，任一 cmd_exitcode 违规时转由内置实现统一拦截并返回同形结果。
            return localRunChecks(contract, root);
          }
          return extRunChecks(contract, defaultRoot);
        };
        cached = { runChecks: wrapped, source: file, reused: true };
        return cached;
      }
    } catch (_err) { /* 换下一个候选 */ }
  }
  cached = { runChecks: localRunChecks, source: 'builtin', reused: false };
  return cached;
}

/** 仅测试用：清掉缓存。 */
export function resetCheckerCache() {
  cached = null;
}

/** 字符串级逃逸检查：解析后的绝对路径必须落在 root 之内。 */
export function resolveInside(root, target) {
  const base = resolve(root);
  const abs = isAbsolute(String(target)) ? resolve(String(target)) : resolve(base, String(target));
  const withSep = base.endsWith('/') ? base : base + '/';
  if (abs !== base && !abs.startsWith(withSep)) {
    const err = new Error('路径逃逸：' + abs + ' 不在 ' + base + ' 之内');
    err.code = 'PATH_ESCAPE';
    throw err;
  }
  return abs;
}

async function realpathInside(root, abs) {
  const base = await realpath(resolve(root));
  const real = await realpath(abs);
  const withSep = base.endsWith('/') ? base : base + '/';
  if (real !== base && !real.startsWith(withSep)) {
    const err = new Error('路径逃逸（symlink）：' + real + ' 不在 ' + base + ' 之内');
    err.code = 'PATH_ESCAPE';
    throw err;
  }
  return real;
}

function runCommand(argv, cwd, timeoutMs) {
  return new Promise((done) => {
    let child = null;
    try {
      // shell:false 显式写出来（默认值也必须是它）：argv 直接进 execve，
      // 不经过任何 shell 解释，元字符已在上游 checkCommandArgv 拦过一道。
      // env 用 scrubbedEnv()：即使命令是白名单里的，也不该看见 API Key。
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env: scrubbedEnv(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (err) {
      done({ code: -1, stdout: '', stderr: describe(err), timedOut: false });
      return;
    }
    let out = '';
    let errOut = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (_e) { try { child.kill('SIGKILL'); } catch (_e2) { /* ignore */ } }
    }, timeoutMs);
    if (child.stdout) child.stdout.on('data', (b) => { if (out.length < MAX_OUTPUT) out += String(b); });
    if (child.stderr) child.stderr.on('data', (b) => { if (errOut.length < MAX_OUTPUT) errOut += String(b); });
    child.on('error', (err) => { clearTimeout(timer); done({ code: -1, stdout: out, stderr: describe(err), timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); done({ code: code == null ? -1 : code, stdout: out, stderr: errOut, timedOut }); });
  });
}

/** 内置契约校验（语义与 team-hardening/lib/contract.js 一致）。 */
export async function localRunChecks(contract, defaultRoot) {
  const c = contract && typeof contract === 'object' ? contract : {};
  const root = resolve(defaultRoot == null || defaultRoot === '' ? process.cwd() : String(defaultRoot));
  const checks = Array.isArray(c.checks) ? c.checks : [];
  const results = [];
  for (let index = 0; index < checks.length; index += 1) {
    const chk = checks[index] && typeof checks[index] === 'object' ? checks[index] : {};
    const kind = String(chk.kind == null ? '' : chk.kind);
    const record = { index, kind, target: chk.path == null ? null : String(chk.path), passed: false, detail: '' };
    try {
      if (kind === 'file_exists' || kind === 'file_nonempty') {
        if (record.target == null) throw new Error('缺少 path');
        const abs = resolveInside(root, record.target);
        await realpathInside(root, abs);
        const st = await stat(abs);
        if (!st.isFile()) throw new Error('不是普通文件');
        if (kind === 'file_nonempty' && st.size <= 0) throw new Error('文件为空');
        record.passed = true;
        record.detail = 'size=' + st.size;
      } else if (kind === 'json_schema') {
        if (record.target == null) throw new Error('缺少 path');
        if (!chk.schema || typeof chk.schema !== 'object') throw new Error('缺少 schema');
        const abs = resolveInside(root, record.target);
        await realpathInside(root, abs);
        const text = await readFile(abs, 'utf8');
        let value = null;
        try { value = JSON.parse(text); } catch (err) { throw new Error('不是合法 JSON：' + describe(err)); }
        const problems = await validateJsonSchema(chk.schema, value);
        if (Array.isArray(problems) && problems.length > 0) {
          throw new Error('JSON schema 不符：' + problems.slice(0, 5).map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join('; '));
        }
        record.passed = true;
        record.detail = 'schema ok';
      } else if (kind === 'regex_content') {
        if (record.target == null) throw new Error('缺少 path');
        const pattern = String(chk.pattern == null ? '' : chk.pattern);
        if (pattern === '') throw new Error('缺少 pattern');
        if (pattern.length > MAX_PATTERN_LENGTH) throw new Error('pattern 超过 ' + MAX_PATTERN_LENGTH + ' 字符');
        const abs = resolveInside(root, record.target);
        await realpathInside(root, abs);
        const st = await stat(abs);
        if (st.size > MAX_REGEX_INPUT) throw new Error('文件超过 ' + MAX_REGEX_INPUT + ' 字节，拒绝正则匹配');
        const text = await readFile(abs, 'utf8');
        const flags = chk.flags == null || String(chk.flags) === '' ? 'm' : String(chk.flags);
        const re = new RegExp(pattern, flags);
        if (!re.test(text)) throw new Error('未匹配 /' + pattern + '/' + flags);
        record.passed = true;
        record.detail = 'matched';
      } else if (kind === 'cmd_exitcode') {
        const rawArgv = Array.isArray(chk.command) ? chk.command : [];
        if (rawArgv.length === 0) throw new Error('缺少 command 数组');
        // P0-2：契约来自模型输出，等价于「模型可以指定本机任意程序」。
        // 二进制白名单 + 元字符拦截 + 绝对路径沙箱在这里做，不通过就不执行。
        // checkCommandArgv 返回 { argv, bin, tier }；这里只取已安检过的 argv。
        const argv = checkCommandArgv(rawArgv, { contract: c, root }).argv;
        for (let ai = 1; ai < argv.length; ai += 1) {
          for (const cand of extractPathCandidates(argv[ai])) {
            if (cand && cand.charAt(0) === '/') {
              await realpathInsideSandbox(root, cand, 'cmd_exitcode 参数');
            }
          }
        }
        const expect = chk.expect_exit == null ? 0 : Number(chk.expect_exit);
        const timeoutMs = Math.max(1000, Math.min(600000, Math.round(Number(chk.timeout_ms) || 60000)));
        const r = await runCommand(argv, root, timeoutMs);
        record.target = argv.join(' ');
        if (r.timedOut) throw new Error('命令超时（' + timeoutMs + 'ms）：' + argv.join(' '));
        if (r.code !== expect) {
          throw new Error('退出码 ' + r.code + ' != ' + expect + '；stderr=' + String(r.stderr || '').slice(0, 400));
        }
        record.passed = true;
        record.detail = 'exit=' + r.code;
      } else {
        record.detail = 'unknown check kind: ' + kind;
      }
    } catch (err) {
      record.passed = false;
      record.detail = record.detail === '' ? describe(err) : record.detail;
    }
    results.push(record);
  }
  const unmet = results.filter((r) => r.passed !== true).length;
  return { root, results, unmet, passed: results.length > 0 && unmet === 0, checks };
}

export default {
  loadChecker,
  localRunChecks,
  resolveInside,
  contractModuleCandidates,
  resetCheckerCache,
  checkCommandArgv,
  scrubbedEnv,
  execAllowed,
  inspectCommandArgv,
};
