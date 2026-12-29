/**
 * dsh-dag-fanout / workrun.js
 *
 * dag_work 三段式流水线的编排层。所有外部能力（网关、spawn_worker、worker_wait、
 * 契约校验、token 计量）都由调用方注入，因此本模块可在 Node 里用假实现直接单测，
 * 不依赖 ctx、不依赖真实网关。
 *
 *   Stage 1（旗舰）：把目标拆成 N 个写权限互斥的子任务，并为每个子任务定 outputContract。
 *   Stage 2（轻量梯队）：并发拉起 Worker；上下文只含「全局接口契约 + 当前子任务」；
 *            契约不达标先重试 1 次（同模型），仍不达标才升级到旗舰模型兜底。
 *   Stage 3（旗舰）：代码层复核契约 + 检测文件覆盖冲突，再由旗舰产出集成验收报告。
 *
 * 硬预算：每一步模型调用 / 每个 Worker 结算后都把 token 计入 budget；
 * 触达上限立即熔断（后续子任务标记 skipped，已完成的产物保留）。
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { resolveInSandbox, realpathInsideSandbox } from './fsutil.js';
import {
  usageTotal,
  buildStage1Messages,
  buildStage2Prompt,
  buildStage3Messages,
  normalizeWorkPlan,
  parsePlanJsonStrict,
  detectScopeConflicts,
  workerModelFor,
} from './work.js';

const NL = String.fromCharCode(10);
const STAGE1_TIMEOUT_MS = 180000;
const STAGE3_TIMEOUT_MS = 180000;
const DEFAULT_WORKER_TIMEOUT_MS = 600000;
const SNAP_SKIP = new Set(['.git', 'node_modules', '.dsh']);
const SNAP_MAX_FILES = 4000;
const SNAP_HASH_MAX_BYTES = 2 * 1024 * 1024;
const DIGEST_PER_FILE_CHARS = 600;
const DIGEST_MAX_TOTAL_CHARS = 8000;

function describe(err) {
  if (err == null) return 'unknown error';
  const code = err.code ? '[' + err.code + '] ' : '';
  return code + (err.message || String(err));
}

function asView(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(String(v)); } catch (_e) { return null; }
}

function hashBuffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function isExistingDir(root) {
  try {
    const st = await stat(resolve(root));
    return st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * 轻量目录快照：相对路径 → 指纹（<=2MB 走 sha256，大文件走 size+mtime）。
 * root 不存在时返回 null（便于纯内存单测传虚拟路径 /repo）。
 */
async function snapshotRoot(root) {
  if (!(await isExistingDir(root))) return null;
  const base = resolve(root);
  const out = new Map();
  const walk = async (dir, relPrefix) => {
    if (out.size >= SNAP_MAX_FILES) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.size >= SNAP_MAX_FILES) break;
      const name = ent.name;
      if (SNAP_SKIP.has(name)) continue;
      const rel = relPrefix ? (relPrefix + '/' + name) : name;
      const full = join(dir, name);
      if (ent.isDirectory()) {
        await walk(full, rel);
      } else if (ent.isFile()) {
        try {
          const st = await stat(full);
          if (st.size <= SNAP_HASH_MAX_BYTES) {
            out.set(rel, hashBuffer(await readFile(full)));
          } else {
            out.set(rel, 'size:' + st.size + ':mtime:' + Math.round(st.mtimeMs));
          }
        } catch { /* ignore transient file */ }
      }
    }
  };
  await walk(base, '');
  return out;
}

async function hashDeclaredFiles(root, relFiles) {
  const out = new Map();
  if (!(await isExistingDir(root))) return out;
  const base = resolve(root);
  for (const rel of (Array.isArray(relFiles) ? relFiles : [])) {
    try {
      const abs = resolveInSandbox(base, rel, 'snapshot');
      const real = await realpathInsideSandbox(base, abs, 'snapshot');
      if (!real) continue;
      const st = await stat(real);
      if (!st.isFile()) continue;
      if (st.size <= SNAP_HASH_MAX_BYTES) out.set(rel, hashBuffer(await readFile(real)));
      else out.set(rel, 'size:' + st.size + ':mtime:' + Math.round(st.mtimeMs));
    } catch { /* ignore missing or escaped file */ }
  }
  return out;
}

async function buildFileDigest(root, subtasks) {
  if (!(await isExistingDir(root))) return '';
  const base = resolve(root);
  const parts = [];
  let total = 0;
  for (const st of (Array.isArray(subtasks) ? subtasks : [])) {
    for (const rel of (Array.isArray(st.files) ? st.files : [])) {
      if (total >= DIGEST_MAX_TOTAL_CHARS) break;
      try {
        const abs = resolveInSandbox(base, rel, 'digest');
        const real = await realpathInsideSandbox(base, abs, 'digest');
        if (!real) continue;
        const fsStat = await stat(real);
        if (!fsStat.isFile()) continue;
        const raw = await readFile(real, 'utf8');
        const room = Math.min(DIGEST_PER_FILE_CHARS, DIGEST_MAX_TOTAL_CHARS - total);
        const clip = raw.length > room ? raw.slice(0, room) + '\n…[截断]' : raw;
        parts.push('### ' + rel + NL + clip);
        total += clip.length;
      } catch { /* skip unreadable */ }
    }
  }
  return parts.join(NL + NL);
}

/** 把子任务的契约转成 spawn_worker 需要的 JSON 文本。 */
export function contractArg(subtask) {
  const c = subtask && subtask.contract ? subtask.contract : { checks: [] };
  return JSON.stringify(c);
}

/**
 * 跑完整三段式。返回 { status, task, plan, subtasks, results, conflicts, regressions,
 * stage3, warnings, budget, stage1Raw }。
 */
export async function runWork(input) {
  const i = input || {};
  const task = String(i.task == null ? '' : i.task).trim();
  if (task === '') throw new Error('task 必填：给出要让流水线完成的目标');
  const root = String(i.root == null || i.root === '' ? process.cwd() : i.root);
  const gateway = i.gateway;
  if (!gateway || typeof gateway.complete !== 'function') throw new Error('runWork 需要注入 gateway.complete');
  const budget = i.budget;
  if (!budget || typeof budget.add !== 'function') throw new Error('runWork 需要注入 budget');
  const flagship = String(i.flagship == null ? '' : i.flagship);
  if (flagship === '') throw new Error('runWork 需要注入 flagship 模型');
  const lights = Array.isArray(i.lights) ? i.lights.map((x) => String(x)) : [];
  const concurrency = Math.max(1, Math.min(16, Math.round(Number(i.concurrency) || 6)));
  const progress = typeof i.onProgress === 'function' ? i.onProgress : function () {};
  const workerTimeoutMs = Math.max(1000, Math.round(Number(i.workerTimeoutMs) || DEFAULT_WORKER_TIMEOUT_MS));
  const allowExec = i.allowExec === true;
  const warnings = [];

  const noteWarn = (stage) => {
    const snap = budget.snapshot();
    if (snap.warn && snap.exceeded !== true) {
      if (!warnings.some((w) => w.code === 'BUDGET_WARN')) {
        warnings.push({ code: 'BUDGET_WARN', stage, ratio: snap.ratio, message: 'token 预算已用 ' + (snap.ratio * 100).toFixed(1) + '%（>= 85%），后续派发会更保守' });
      }
    }
    if (snap.exceeded && !warnings.some((w) => w.code === 'BUDGET_EXCEEDED')) {
      warnings.push({ code: 'BUDGET_EXCEEDED', stage, ratio: snap.ratio, message: 'token 预算已熔断（' + snap.used + '/' + snap.limit + '），停止派发新子任务并保留已完成产物' });
    }
    return snap;
  };

  /* ------------------------------ Stage 1 ------------------------------ */
  const maxSubtasks = Math.max(1, Math.min(12, Math.round(Number(i.maxSubtasks) || 6)));
  let plan = null;
  let stage1Raw = '';
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const messages = buildStage1Messages({ task, hint: i.hint, maxSubtasks });
    if (attempt > 0 && lastError !== '') {
      messages.push({ role: 'user', content: '上一次输出没有通过校验：' + lastError + NL + '请重新输出完整 JSON，不要解释。' });
    }
    progress({ type: 'stage1-start', attempt: attempt + 1, model: flagship });
    const res = await gateway.complete({ model: flagship, messages, timeoutMs: STAGE1_TIMEOUT_MS, temperature: 0.2 });
    budget.add(usageTotal(res && res.usage));
    stage1Raw = (res && res.text) || '';
    try {
      // P1-5：dag_work 走严格解析（trim 后整体 JSON.parse，顶层必须对象），
      // 不再从废话/围栏里抠 JSON——抠错一次就是整条流水线用错数据开跑。
      plan = normalizeWorkPlan(parsePlanJsonStrict(stage1Raw), { root, maxSubtasks, allowExec });
      break;
    } catch (err) {
      lastError = describe(err);
      if (attempt === 1) throw new Error('Stage1 拆解失败（已回喂重试 1 次）：' + lastError);
    }
  }
  if (plan == null) throw new Error('Stage1 拆解失败：未能得到可用的子任务规划');
  noteWarn('stage1');
  progress({ type: 'stage1-done', subtasks: plan.subtasks.length });

  /* ------------------------------ Stage 2 ------------------------------ */
  const preSnap = await snapshotRoot(root);
  const settledHashes = new Map();
  const results = {};
  const queue = plan.subtasks.map((st, idx) => ({ st, idx }));
  let next = 0;

  const runOne = async (st, idx) => {
    const subtaskStartedAt = Date.now();
    const attempts = [];
    let totalTokens = 0;
    const initialModel = workerModelFor(lights, idx, flagship);
    const modelPlan = initialModel === flagship ? [flagship, flagship] : [initialModel, initialModel, flagship];
    let model = initialModel;
    let last = null;
    for (let round = 0; round < modelPlan.length; round += 1) {
      if (budget.snapshot().exceeded) {
        attempts.push({ model: modelPlan[round], status: 'skipped', error: '预算熔断：未派发' });
        break;
      }
      model = modelPlan[round];
      const prompt = buildStage2Prompt({ globalContract: plan.globalContract, subtask: st });
      let spawned = null;
      try {
        spawned = await i.spawnWorker({
          prompt,
          model,
          contract: contractArg(st),
          label: 'work-' + st.id,
          cwd: root,
        });
      } catch (err) {
        attempts.push({ model, status: 'spawn-failed', error: describe(err), tokens: 0 });
        last = attempts[attempts.length - 1];
        if (round === 0 && initialModel !== flagship && modelPlan[1] === initialModel) round += 1;
        continue;
      }
      if (!spawned || spawned.ok !== true) {
        attempts.push({ model, status: 'spawn-failed', error: (spawned && spawned.error) || 'spawn_worker 返回失败', tokens: 0 });
        last = attempts[attempts.length - 1];
        if (round === 0 && initialModel !== flagship && modelPlan[1] === initialModel) round += 1;
        continue;
      }
      let waited = null;
      let waitFailedErr = null;
      try {
        waited = await i.waitWorker(spawned.worker_id, workerTimeoutMs);
      } catch (err) {
        waitFailedErr = err;
      }
      let tokens = 0;
      if (typeof i.usageOf === 'function') {
        try { tokens = Number(await i.usageOf(spawned.child_id, spawned.worker_id)) || 0; } catch (_e) { tokens = 0; }
      }
      totalTokens += tokens;
      budget.add(tokens);
      if (waitFailedErr) {
        if (typeof i.killWorker === 'function' && spawned.worker_id) {
          await i.killWorker(spawned.worker_id).catch(() => {});
        }
        last = {
          model,
          status: 'wait-failed',
          workerId: spawned.worker_id,
          childId: spawned.child_id,
          error: describe(waitFailedErr),
          tokens,
        };
        attempts.push(last);
        noteWarn('stage2');
        if (budget.snapshot().exceeded) break;
        if (typeof i.killWorker !== 'function') {
          warnings.push({ code: 'WORKER_NO_KILL', stage: 'stage2', message: st.id + ' wait 失败且宿主未提供终止工具，停止重试以防并发写同一文件' });
          last.error += '（未配置终止接口，停止重试以防并发写同一文件）';
          break;
        }
        continue;
      }
      const view = asView(waited ? waited.worker : null);
      const verdict = view ? view.verdict : null;
      const passed = verdict === 'passed';
      last = {
        model,
        workerId: spawned.worker_id,
        childId: spawned.child_id,
        status: passed ? 'passed' : (view && view.status ? view.status : (waited && waited.settled === false ? 'timeout' : 'failed')),
        verdict,
        tokens,
        contract: view ? view.contract : null,
        error: view ? (view.diagnostic || '') : (waited ? '拿不到 worker 状态' : ''),
      };
      attempts.push(last);
      noteWarn('stage2');
      if (passed) {
        if (preSnap !== null) {
          const hashes = await hashDeclaredFiles(root, st.files);
          for (const [file, hash] of hashes.entries()) {
            settledHashes.set(file, { owner: st.id, hash });
          }
        }
        break;
      }
      if (budget.snapshot().exceeded) break;
      if (waited && waited.settled === false) {
        if (typeof i.killWorker === 'function' && spawned.worker_id) {
          await i.killWorker(spawned.worker_id).catch(() => {});
        } else {
          warnings.push({ code: 'WORKER_NO_KILL', stage: 'stage2', message: st.id + ' 等待超时且宿主未提供终止工具，停止重试以防并发写同一文件' });
          last.error = (last.error || 'worker wait timeout') + '（未配置终止接口，停止重试以防并发写同一文件）';
          break;
        }
      }
    }
    const chosen = last || attempts[attempts.length - 1] || {};
    const upgraded = attempts.length > 1 && chosen.model === flagship && flagship !== initialModel;
    results[st.id] = {
      id: st.id,
      title: st.title,
      model: chosen.model || model,
      status: chosen.status || 'failed',
      verdict: chosen.verdict || null,
      upgraded,
      tokens: totalTokens,
      elapsedMs: Date.now() - subtaskStartedAt,
      contract: chosen.contract || null,
      error: chosen.error || '',
      workerId: chosen.workerId || '',
      attempts,
    };
    progress({ type: 'subtask-end', id: st.id, status: results[st.id].status, model: results[st.id].model, upgraded });
    return results[st.id];
  };

  const runners = [];
  const slots = Math.min(concurrency, Math.max(1, queue.length));
  for (let w = 0; w < slots; w += 1) {
    runners.push((async () => {
      for (;;) {
        const myIdx = next;
        next += 1;
        if (myIdx >= queue.length) return;
        const item = queue[myIdx];
        if (budget.snapshot().exceeded) {
          results[item.st.id] = {
            id: item.st.id, title: item.st.title, model: '', status: 'skipped', verdict: null,
            upgraded: false, tokens: 0, elapsedMs: 0, contract: null, workerId: '',
            error: '预算熔断：未派发（已保留已完成子任务产物）', attempts: [],
          };
          progress({ type: 'subtask-skip', id: item.st.id });
          continue;
        }
        await runOne(item.st, item.idx);
      }
    })());
  }
  await Promise.all(runners);
  noteWarn('stage2-end');

  /* ------------------------------ Stage 3 ------------------------------ */
  const conflicts = detectScopeConflicts(plan.subtasks);
  if (preSnap !== null) {
    const postSnap = await snapshotRoot(root);
    if (postSnap !== null) {
      const declaredSet = new Set();
      for (const st of plan.subtasks) {
        const scope = Array.isArray(st.writeScope) ? st.writeScope : (Array.isArray(st.files) ? st.files : []);
        for (const f of scope) declaredSet.add(String(f));
      }
      for (const [file, rec] of settledHashes.entries()) {
        if (!postSnap.has(file) || postSnap.get(file) !== rec.hash) {
          conflicts.push({ file, owners: [rec.owner, '(完工后被其它并行任务覆盖或删除)'] });
        }
      }
      for (const [file, hash] of postSnap.entries()) {
        if (!declaredSet.has(file) && preSnap.get(file) !== hash) {
          conflicts.push({ file, owners: ['(越权写入：未在任何子任务 writeScope 声明)'] });
        }
      }
      for (const file of preSnap.keys()) {
        if (!postSnap.has(file) && !declaredSet.has(file)) {
          conflicts.push({ file, owners: ['(越权删除：未在任何子任务 writeScope 声明)'] });
        }
      }
    }
  }

  const regressions = [];
  if (typeof i.runChecks === 'function') {
    const checks = plan.subtasks
      .filter((st) => results[st.id] && results[st.id].status === 'passed')
      .map(async (st) => {
        try {
          const chk = await i.runChecks(st.contract, root);
          if (!chk || chk.passed !== true) {
            const bad = chk && Array.isArray(chk.results)
              ? chk.results.filter((x) => !x.passed).map((x) => x.kind + ' ' + (x.target || '') + ' ' + (x.detail || '')).join('; ')
              : '复核未通过';
            return { id: st.id, detail: bad === '' ? '复核未通过' : bad };
          }
        } catch (err) {
          return { id: st.id, detail: describe(err) };
        }
        return null;
      });
    regressions.push(...(await Promise.all(checks)).filter(Boolean));
    for (const reg of regressions) {
      if (results[reg.id]) {
        results[reg.id].regression = reg.detail;
        results[reg.id].regressed = true;
      }
    }
  }

  let stage3 = '';
  let stage3Failed = false;
  if (budget.snapshot().exceeded) {
    stage3 = '（token 预算已熔断，跳过 Stage3 总装验收；已完成子任务产物保留）';
    noteWarn('stage3-skip');
  } else {
    const contractDigest = plan.subtasks
      .map((st) => st.id + ' files=' + st.files.join(',') + ' exports=' + (st.exports.length > 0 ? st.exports.join('; ') : '—'))
      .join(NL);
    const fileDigest = preSnap !== null ? await buildFileDigest(root, plan.subtasks) : '';
    const messages = buildStage3Messages({
      task,
      subtasks: plan.subtasks,
      results,
      globalContract: plan.globalContract,
      contractDigest,
      regressions,
      conflicts,
      fileDigest,
    });
    try {
      progress({ type: 'stage3-start', model: flagship });
      const res = await gateway.complete({ model: flagship, messages, timeoutMs: STAGE3_TIMEOUT_MS, temperature: 0.2 });
      budget.add(usageTotal(res && res.usage));
      stage3 = (res && res.text) || '';
      noteWarn('stage3-end');
    } catch (err) {
      stage3 = '（Stage3 调用失败：' + describe(err) + '）';
      stage3Failed = true;
    }
  }

  const snap = budget.snapshot();
  const failedCount = plan.subtasks.filter((st) => !results[st.id] || results[st.id].status !== 'passed').length;
  // 空报告也算异常（模型返回空文本时总装验收等于没做）。
  if (stage3 === '') stage3Failed = true;
  // 任一失败源存在 → done-with-failures；预算熔断（stopped-budget）优先级最高。
  const anyFailure = failedCount > 0 || conflicts.length > 0 || regressions.length > 0 || stage3Failed;
  const status = snap.exceeded ? 'stopped-budget' : (anyFailure ? 'done-with-failures' : 'done');
  return {
    status,
    task,
    root,
    flagship,
    lights,
    plan,
    subtasks: plan.subtasks,
    results,
    conflicts,
    regressions,
    stage3,
    warnings,
    budget: snap,
    stage1Raw,
  };
}
