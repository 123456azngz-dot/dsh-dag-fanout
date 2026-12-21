/**
 * dsh-dag-fanout / artifacts.test.mjs
 *
 * artifacts 目录 + manifest + 文件引用注入单测：
 * writeArtifact 落盘与 sha256 清单、runDag 长产物自动存盘、
 * 下游摘录+文件引用注入、inlineUpstream / noArtifact 开关。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeArtifact, readArtifactsManifest, runPaths } from '../lib/store.js';
import { runDag, normalizeNode, LIMITS } from '../lib/engine.js';

const tmpRoot = () => mkdtempSync(join(tmpdir(), 'dsh-art-run-'));

/** 假网关：按模型名注入行为；记录每次调用的 messages 供下游注入断言。 */
function fakeGateway(behavior) {
  const calls = [];
  return {
    calls,
    complete: async ({ model, messages }) => {
      calls.push({ model, messages });
      const b = behavior[model];
      if (b === undefined) throw Object.assign(new Error('HTTP 404 model not found: ' + model), { status: 404 });
      return { text: b, usage: { total_tokens: 10 }, model, elapsed: 1 };
    },
  };
}

test('LIMITS 带 artifactThreshold=8000 / artifactHeadChars=800', () => {
  assert.equal(LIMITS.artifactThreshold, 8000);
  assert.equal(LIMITS.artifactHeadChars, 800);
});

test('normalizeNode 解析 inlineUpstream / noArtifact 布尔开关（默认 false）', () => {
  const on = normalizeNode({ id: 'A', model: 'm', prompt: 'p', inlineUpstream: true, noArtifact: true });
  assert.equal(on.inlineUpstream, true);
  assert.equal(on.noArtifact, true);
  const off = normalizeNode({ id: 'A', model: 'm', prompt: 'p' });
  assert.equal(off.inlineUpstream, false);
  assert.equal(off.noArtifact, false);
});

test('writeArtifact 落盘 + sha256 清单登记；同节点覆盖为单条目', async () => {
  const runsRoot = tmpRoot();
  try {
    const content = 'hello artifact';
    const e1 = await writeArtifact(runsRoot, 'art-1', 'A1', content);
    assert.equal(e1.nodeId, 'A1');
    assert.equal(e1.file, 'artifacts/A1.md');
    assert.equal(e1.bytes, Buffer.byteLength(content, 'utf8'));
    assert.equal(e1.sha256, createHash('sha256').update(content, 'utf8').digest('hex'));
    const paths = runPaths(runsRoot, 'art-1');
    assert.equal(await readFile(join(paths.artifactsDir, 'A1.md'), 'utf8'), content);
    const e2 = await writeArtifact(runsRoot, 'art-1', 'A1', 'v2-content');
    const man = await readArtifactsManifest(runsRoot, 'art-1');
    assert.deepEqual(Object.keys(man), ['A1']);
    assert.equal(man.A1.sha256, e2.sha256);
    assert.equal(man.A1.bytes, Buffer.byteLength('v2-content', 'utf8'));
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('readArtifactsManifest 无清单返回空对象', async () => {
  const runsRoot = tmpRoot();
  try {
    assert.deepEqual(await readArtifactsManifest(runsRoot, 'no-such-run'), {});
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('runDag 长产物自动存盘，下游收到摘录+文件引用而非全文', async () => {
  const runsRoot = tmpRoot();
  try {
    const LONG = 'H'.repeat(3000) + 'TAILMARK-XYZ' + 'T'.repeat(6000);
    const gw = fakeGateway({ 'm/long': LONG, 'm/down': 'down-ok' });
    const dag = { task: 't', nodes: [
      { id: 'A', kind: 'text', model: 'm/long', prompt: 'make long', deps: [], retries: 0 },
      { id: 'B', kind: 'text', model: 'm/down', prompt: 'summarize', deps: ['A'], retries: 0 },
    ] };
    const result = await runDag({ dag, gateway: gw, runsRoot, runId: 'art-e2e', pool: [] });
    assert.equal(result.ok, 2);
    const envA = result.nodes.A;
    assert.ok(envA.artifact, 'A 的 envelope 带 artifact 引用');
    assert.equal(envA.artifact.file, 'artifacts/A.md');
    const man = await readArtifactsManifest(runsRoot, 'art-e2e');
    assert.ok(man.A && man.A.bytes >= 8000);
    const disk = await readFile(join(runPaths(runsRoot, 'art-e2e').artifactsDir, 'A.md'), 'utf8');
    assert.equal(disk, LONG);
    const down = gw.calls.find(c => c.model === 'm/down');
    const text = down.messages.map(m => m.content).join('\n');
    assert.ok(text.includes('[完整产物已存盘]'), '注入文件引用行');
    assert.ok(text.includes('file=artifacts/A.md'));
    assert.ok(text.includes('sha256='));
    assert.ok(!text.includes('TAILMARK-XYZ'), '800 字摘录之外的内容不注入');
    assert.ok(result.nodes.B.status === 'ok' && !result.nodes.B.artifact, '短产物不落盘');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('inlineUpstream:true 下游收到全文注入，不出文件引用', async () => {
  const runsRoot = tmpRoot();
  try {
    const LONG = 'H'.repeat(3000) + 'TAILMARK-XYZ' + 'T'.repeat(6000);
    const gw = fakeGateway({ 'm/long': LONG, 'm/down': 'ok' });
    const dag = { task: 't', nodes: [
      { id: 'A', kind: 'text', model: 'm/long', prompt: 'p', deps: [], retries: 0 },
      { id: 'B', kind: 'text', model: 'm/down', prompt: 'p', deps: ['A'], retries: 0, inlineUpstream: true },
    ] };
    const result = await runDag({ dag, gateway: gw, runsRoot, runId: 'art-inline', pool: [] });
    assert.equal(result.ok, 2);
    const down = gw.calls.find(c => c.model === 'm/down');
    const text = down.messages.map(m => m.content).join('\n');
    assert.ok(text.includes('TAILMARK-XYZ'), '全文注入');
    assert.ok(!text.includes('[完整产物已存盘]'), '无文件引用行');
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('noArtifact:true 抑制长产物存盘', async () => {
  const runsRoot = tmpRoot();
  try {
    const LONG = 'K'.repeat(9000);
    const gw = fakeGateway({ 'm/long': LONG });
    const dag = { task: 't', nodes: [
      { id: 'A', kind: 'text', model: 'm/long', prompt: 'p', deps: [], retries: 0, noArtifact: true },
    ] };
    const result = await runDag({ dag, gateway: gw, runsRoot, runId: 'art-noa', pool: [] });
    assert.equal(result.ok, 1);
    assert.equal(result.nodes.A.artifact, undefined);
    assert.deepEqual(await readArtifactsManifest(runsRoot, 'art-noa'), {});
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('短产物（< artifactThreshold）不落盘', async () => {
  const runsRoot = tmpRoot();
  try {
    const gw = fakeGateway({ 'm/short': 'short output' });
    const dag = { task: 't', nodes: [
      { id: 'A', kind: 'text', model: 'm/short', prompt: 'p', deps: [], retries: 0 },
    ] };
    const result = await runDag({ dag, gateway: gw, runsRoot, runId: 'art-short', pool: [] });
    assert.equal(result.ok, 1);
    assert.equal(result.nodes.A.artifact, undefined);
    assert.deepEqual(await readArtifactsManifest(runsRoot, 'art-short'), {});
  } finally {
    rmSync(runsRoot, { recursive: true, force: true });
  }
});
