/**
 * dsh-dag-fanout / store.js
 *
 * run 目录的读写。作者：面板与工具共用同一份磁盘事实，插件不持有运行状态（Q14=A）。
 *
 *   <runsRoot>/<runId>/
 *     run.json            运行清单（DAG 定义 + 状态 + 预估 + 元数据）
 *     pool.json           本次可用的模型池快照
 *     nodes/<nodeId>.json 单节点产物信封 {status, model, tokens, elapsed, output, error, ...}
 *     SUMMARY.md          人读的整轮汇总
 *     REPORT.md           论证/交付报告（dag_debate 等落盘）
 */

import { readFile, writeFile, readdir, stat, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { safeId, ensureDir, atomicWriteJson, readJsonOrNull } from './fsutil.js';
import { withLock } from './mutex.js';

// safeId 由 fsutil.js 统一实现（非法 id 抛 AppError），此处再导出以保持向后兼容。
export { safeId };

/**
 * DSH 数据根目录（跨平台）：DSH_HOME 显式指定时用它（这是 Termux 等受限宿主
 * 迁移 home 的唯一口子），否则退回 os.homedir()。所有插件路径都应从这里出发，
 * 不要再散写平台私有的绝对路径。
 */
export function dshHome() {
  const env = process.env.DSH_HOME;
  if (env && env.trim() !== '') return env.trim();
  return homedir();
}

/** 默认产出根目录：DAG_RUNS_DIR > ~/.dsh/dag-runs（不污染工作区，Q27=B）。 */
export function defaultRunsRoot() {
  const env = process.env.DAG_RUNS_DIR;
  if (env && env.trim() !== '') return env.trim();
  return join(dshHome(), '.dsh', 'dag-runs');
}

export function newRunId(prefix = 'run') {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  return `${prefix}-${stamp}-${rand}`;
}

export function runPaths(runsRoot, runId) {
  const root = resolve(runsRoot);
  const dir = join(root, safeId(runId));
  return {
    runsRoot: root,
    runDir: dir,
    manifest: join(dir, 'run.json'),
    pool: join(dir, 'pool.json'),
    summary: join(dir, 'SUMMARY.md'),
    report: join(dir, 'REPORT.md'),
    job: join(dir, 'job.json'),
    nodesDir: join(dir, 'nodes'),
    artifactsDir: join(dir, 'artifacts'),
    artifactsManifest: join(dir, 'artifacts', 'manifest.json'),
    nodeFile: (nodeId) => join(dir, 'nodes', `${safeId(nodeId)}.json`),
  };
}

export async function ensureRunDir(paths) {
  await ensureDir(paths.nodesDir);
  return paths;
}

export async function writeManifest(paths, manifest) {
  await ensureRunDir(paths);
  await atomicWriteJson(paths.manifest, manifest);
  return paths.manifest;
}

export async function readManifest(runsRoot, runId) {
  const paths = runPaths(runsRoot, runId);
  const text = await readFile(paths.manifest, 'utf8');
  return JSON.parse(text);
}

export async function readManifestOrNull(runsRoot, runId) {
  const paths = runPaths(runsRoot, runId);
  return readJsonOrNull(paths.manifest);
}

export async function readJob(runsRoot, runId) {
  const paths = runPaths(runsRoot, runId);
  return readJsonOrNull(paths.job);
}

/**
 * 读-改-写 run.json。
 *
 * P1-4：并发节点会同时调这里（每个节点完成都要更新一次 run.json 的 nodes 表），
 * 无锁时后写的把先写的补丁吞掉。这里按 runId 串行进临界区：读、合并、原子写
 * 三步在同一把锁内完成，不同 run 之间不互相阻塞。
 */
export async function updateManifest(runsRoot, runId, patch) {
  const paths = runPaths(runsRoot, runId);
  return withLock(`manifest:${safeId(runId)}`, async () => {
    let current = {};
    try { current = JSON.parse(await readFile(paths.manifest, 'utf8')); } catch { current = {}; }
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    await atomicWriteJson(paths.manifest, next);
    return next;
  });
}

export async function writeNodeOutput(runsRoot, runId, nodeId, envelope) {
  const paths = runPaths(runsRoot, runId);
  await ensureRunDir(paths);
  const file = paths.nodeFile(nodeId);
  await atomicWriteJson(file, envelope);
  return file;
}

export async function readNodeOutput(runsRoot, runId, nodeId) {
  const paths = runPaths(runsRoot, runId);
  try {
    return JSON.parse(await readFile(paths.nodeFile(nodeId), 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/** 读回整轮所有节点产物（重跑单节点时复用上游，Q19=B）。 */
export async function readAllNodeOutputs(runsRoot, runId) {
  const paths = runPaths(runsRoot, runId);
  const out = {};
  let names = [];
  try { names = await readdir(paths.nodesDir); } catch { return out; }
  const jsonNames = names.filter((name) => name.endsWith('.json'));
  const entries = await Promise.all(jsonNames.map(async (name) => {
    try {
      const value = JSON.parse(await readFile(join(paths.nodesDir, name), 'utf8'));
      return [name.slice(0, -5), value];
    } catch { return null; }
  }));
  for (const entry of entries) if (entry) out[entry[0]] = entry[1];
  return out;
}

/**
 * 把节点长产物存盘为 artifact 文件并登记进 artifacts/manifest.json（sha256 溯源）。
 *
 * P1-4：清单的读-改-写同样按 runId 串行。产物文件本身按 nodeId 命名，不同节点
 * 写不同文件，不需要锁；只有清单是共享的。
 */
export async function writeArtifact(runsRoot, runId, nodeId, content) {
  const paths = runPaths(runsRoot, runId);
  await mkdir(paths.artifactsDir, { recursive: true });
  const safe = safeId(nodeId);
  const rel = 'artifacts/' + safe + '.md';
  await writeFile(join(paths.artifactsDir, safe + '.md'), content, 'utf8');
  const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
  const entry = { nodeId: safe, file: rel, bytes: Buffer.byteLength(content, 'utf8'), sha256, writtenAt: new Date().toISOString() };
  return withLock(`artifacts:${safeId(runId)}`, async () => {
    let list = {};
    try { list = JSON.parse(await readFile(paths.artifactsManifest, 'utf8')); } catch { list = {}; }
    list[safe] = entry;
    await atomicWriteJson(paths.artifactsManifest, list);
    return entry;
  });
}

/** 读回 artifacts 清单（面板/复用重跑用）；没有则返回空对象。 */
export async function readArtifactsManifest(runsRoot, runId) {
  const paths = runPaths(runsRoot, runId);
  try { return JSON.parse(await readFile(paths.artifactsManifest, 'utf8')); } catch { return {}; }
}
export async function writePool(paths, pool) {
  await ensureRunDir(paths);
  await atomicWriteJson(paths.pool, pool);
}

export async function writeSummary(paths, markdown) {
  await ensureRunDir(paths);
  await writeFile(paths.summary, markdown, 'utf8');
  return paths.summary;
}

/** 写整轮论证/交付报告（独立于引擎 SUMMARY.md，供 dag_debate 等落盘）。 */
export async function writeReport(paths, markdown) {
  await ensureRunDir(paths);
  await writeFile(paths.report, markdown, 'utf8');
  return paths.report;
}

/** 读 REPORT.md，没有则返回 null。 */
export async function readReport(runsRoot, runId) {
  const paths = runPaths(runsRoot, runId);
  try { return await readFile(paths.report, 'utf8'); } catch { return null; }
}

/** 面板用：列出最近的 run（按目录 mtime 倒序）；缺少 run.json 时回退读 job.json。 */
export async function listRuns(runsRoot, { limit = 20 } = {}) {
  const root = resolve(runsRoot);
  let names;
  try { names = await readdir(root); } catch { return []; }
  const rows = (await Promise.all(names.map(async (name) => {
    const dir = join(root, name);
    try {
      const st = await stat(dir);
      if (!st.isDirectory()) return null;
      let manifest = null;
      try { manifest = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8')); } catch { manifest = null; }
      if (!manifest) {
        try {
          const job = JSON.parse(await readFile(join(dir, 'job.json'), 'utf8'));
          if (job && typeof job === 'object') {
            manifest = { runId: name, status: job.status || null, task: job.task || null, createdAt: job.startedAt || null };
          }
        } catch { /* ignore */ }
      }
      return { runId: name, mtime: st.mtimeMs, manifest };
    } catch { return null; }
  }))).filter(Boolean);
  rows.sort((a, b) => b.mtime - a.mtime);
  return rows.slice(0, limit);
}
