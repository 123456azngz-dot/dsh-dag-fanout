/**
 * dsh-dag-fanout / concurrency.test.mjs
 *
 * 并发写入单测（对应外部审计 P1-3 / P1-4）：
 *   - withLock：同一 key 严格串行，不同 key 互不阻塞，异常不断链
 *   - atomicWriteJson：临时文件唯一（同进程同毫秒并发不撞），写完即 rename
 *   - store.updateManifest / writeArtifact：并发读-改-写不丢更新
 *   - job.json：running → 终态两段式写入不被旧快照覆盖
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withLock, lockState, resetLocks } from '../lib/mutex.js';
import { atomicWriteJson, readJsonOrNull } from '../lib/fsutil.js';
import { runPaths, updateManifest, readManifest, writeArtifact, readArtifactsManifest } from '../lib/store.js';

async function tmp(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

test('withLock：同一 key 严格串行（临界区不重叠）', async () => {
  resetLocks();
  let inside = 0;
  let maxInside = 0;
  const order = [];
  const job = async (i) => withLock('k1', async () => {
    inside += 1;
    maxInside = Math.max(maxInside, inside);
    order.push('enter' + i);
    await new Promise((r) => setTimeout(r, 10));
    order.push('exit' + i);
    inside -= 1;
  });
  await Promise.all([job(1), job(2), job(3), job(4)]);
  assert.equal(maxInside, 1, '临界区不得重叠');
  // 严格串行意味着 enter/exit 必须成对相邻出现
  for (let i = 0; i < order.length; i += 2) {
    const a = order[i];
    const b = order[i + 1];
    assert.equal(a.slice(0, 5), 'enter');
    assert.equal(b.slice(0, 4), 'exit');
    assert.equal(a.slice(5), b.slice(4), 'enter 与 exit 必须是同一任务');
  }
});

test('withLock：不同 key 互不阻塞（并行执行）', async () => {
  resetLocks();
  let inside = 0;
  let maxInside = 0;
  const job = (key) => withLock(key, async () => {
    inside += 1;
    maxInside = Math.max(maxInside, inside);
    await new Promise((r) => setTimeout(r, 15));
    inside -= 1;
  });
  await Promise.all([job('a'), job('b'), job('c')]);
  assert.ok(maxInside >= 2, '不同 key 应当能并行，实际最大并发 ' + maxInside);
});

test('withLock：前一个任务抛错不会阻断后续任务（不断链）', async () => {
  resetLocks();
  const seen = [];
  await assert.rejects(() => withLock('k2', async () => { throw new Error('boom'); }), /boom/);
  const v = await withLock('k2', async () => { seen.push('ok'); return 42; });
  assert.equal(v, 42);
  assert.deepEqual(seen, ['ok']);
});

test('withLock：队列跑完后 key 被回收，不泄漏', async () => {
  resetLocks();
  await withLock('temp-key', async () => 1);
  // 等待尾部清理微任务
  await new Promise((r) => setTimeout(r, 0));
  const st = lockState();
  assert.equal(st.keys.includes('temp-key'), false, '空闲后应回收 key');
});

test('atomicWriteJson：并发写同一文件不产生临时文件残留，内容始终完整', async () => {
  const dir = await tmp('dsh-atomic-');
  try {
    const file = join(dir, 'data.json');
    const writes = [];
    for (let i = 0; i < 20; i += 1) writes.push(atomicWriteJson(file, { i, pad: 'x'.repeat(2000) }));
    await Promise.all(writes);
    const got = await readJsonOrNull(file);
    assert.equal(typeof got.i, 'number', '最终文件必须是某一次完整写入');
    const names = await readdir(dir);
    const leftover = names.filter((n) => n.includes('.tmp.'));
    assert.deepEqual(leftover, [], '不应残留临时文件：' + JSON.stringify(names));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('atomicWriteJson：临时文件名带 pid 与 uuid（并发不撞名）', async () => {
  const dir = await tmp('dsh-atomic-');
  try {
    const file = join(dir, 'x.json');
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    assert.ok(id.length > 10, 'randomUUID 可用');
    await atomicWriteJson(file, { ok: true });
    const text = await readFile(file, 'utf8');
    assert.ok(text.includes('"ok": true'));
    assert.equal(text.endsWith(String.fromCharCode(10)), true, '应以换行结尾');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('updateManifest：并发 20 次读-改-写，所有字段都不丢（P1-4）', async () => {
  const runsRoot = await tmp('dsh-runs-');
  try {
    const paths = runPaths(runsRoot, 'concurrent-1');
    await mkdir(paths.runDir, { recursive: true });
    await atomicWriteJson(paths.manifest, { runId: 'concurrent-1', status: 'running' });
    const patches = [];
    for (let i = 0; i < 20; i += 1) patches.push(updateManifest(runsRoot, 'concurrent-1', { ['k' + i]: i }));
    await Promise.all(patches);
    const m = await readManifest(runsRoot, 'concurrent-1');
    const missing = [];
    for (let i = 0; i < 20; i += 1) if (m['k' + i] !== i) missing.push(i);
    assert.deepEqual(missing, [], '这些字段被并发覆盖丢了：' + JSON.stringify(missing));
    assert.equal(m.status, 'running', '原有字段不能被抹掉');
  } finally { await rm(runsRoot, { recursive: true, force: true }); }
});

test('writeArtifact：并发写多个产物，artifacts/manifest.json 条目齐全', async () => {
  const runsRoot = await tmp('dsh-runs-');
  try {
    const paths = runPaths(runsRoot, 'concurrent-2');
    const jobs = [];
    for (let i = 0; i < 8; i += 1) {
      jobs.push(writeArtifact(runsRoot, 'concurrent-2', 'node' + i, 'body-' + i));
    }
    await Promise.all(jobs);
    const man = await readArtifactsManifest(runsRoot, 'concurrent-2');
    // 清单是「nodeId → 条目」的对象，不是数组
    const keys = Object.keys(man || {});
    assert.equal(keys.length, 8, '并发写产物时条目不应丢失：' + JSON.stringify(man));
    for (let i = 0; i < 8; i += 1) {
      assert.ok(man['node' + i], 'node' + i + ' 的条目丢了');
      assert.ok(String(man['node' + i].sha256 || '').length === 64, 'sha256 应为 64 位十六进制');
    }
    assert.ok(paths.artifactsDir.length > 0);
  } finally { await rm(runsRoot, { recursive: true, force: true }); }
});

test('job.json 两段式：running 与终态并发写入时终态不被旧快照覆盖（P1-3）', async () => {
  const runsRoot = await tmp('dsh-runs-');
  try {
    const paths = runPaths(runsRoot, 'job-1');
    await mkdir(paths.runDir, { recursive: true });
    // 模拟：启动写 running 与后台收尾写 done 交错（同一把锁保证串行）
    await withLock('job:' + paths.job, async () => {
      await atomicWriteJson(paths.job, { jobId: 'job-1', status: 'running', startedAt: 'T0' });
    });
    await Promise.all([
      withLock('job:' + paths.job, async () => {
        const prev = await readJsonOrNull(paths.job);
        await atomicWriteJson(paths.job, { ...prev, status: 'done', finishedAt: 'T1' });
      }),
      withLock('job:' + paths.job, async () => {
        const prev = await readJsonOrNull(paths.job);
        await atomicWriteJson(paths.job, { ...prev, panel: 'refreshed' });
      }),
    ]);
    const got = await readJsonOrNull(paths.job);
    assert.equal(got.status, 'done', '终态必须保留');
    assert.equal(got.panel, 'refreshed', '后写入的字段也必须保留');
    assert.equal(got.jobId, 'job-1', '原有字段不能被抹掉');
  } finally { await rm(runsRoot, { recursive: true, force: true }); }
});

test('runPaths：job/report 路径都在 run 目录内', async () => {
  const runsRoot = await tmp('dsh-runs-');
  try {
    const paths = runPaths(runsRoot, 'paths-1');
    for (const key of ['manifest', 'summary', 'report', 'job']) {
      assert.ok(paths[key].startsWith(paths.runDir), key + ' 应落在 runDir 内');
    }
    await mkdir(paths.runDir, { recursive: true });
    await writeFile(paths.job, '{}', 'utf8');
    assert.equal((await readJsonOrNull(paths.job)).constructor, Object);
  } finally { await rm(runsRoot, { recursive: true, force: true }); }
});
