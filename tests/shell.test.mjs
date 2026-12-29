/**
 * dsh-dag-fanout / shell.test.mjs
 *
 * kind:'shell' 节点单测：argv 切分、白名单/黑名单/路径锁、环境去敏、
 * 执行（正常/非零退出/超时/取消）、runDag 端到端与汇总审计段。
 *
 * P0-1 之后的重要变化：解释器（node/python3/bash/sh）已进黑名单，
 * 所以这里的样本命令全部换成只读查询命令（cat / printf / sleep）+ 预置文件。
 * 临时目录改用 fs.mkdtemp(os.tmpdir()) 隔离，不再依赖 HOME 下固定目录（P2）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runDag, normalizeNode, normalizeDag, tokenizeCommand, checkShellCommand, shellEnv,
  runShellCommand, executeShellNode, estimateCalls, renderSummary, LIMITS,
} from '../lib/engine.js';
import { runPaths, readManifest } from '../lib/store.js';

/** P2：临时目录用 mkdtemp 在系统 tmp 下创建，测试结束即清理，互不干扰。 */
async function tmp(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

async function cleanup(dir) {
  await rm(dir, { recursive: true, force: true });
}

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

test('tokenizeCommand：基本切分与引号', () => {
  assert.deepEqual(tokenizeCommand('cat a.txt b'), ['cat', 'a.txt', 'b']);
  assert.deepEqual(tokenizeCommand('grep -n "foo bar" a.txt'), ['grep', '-n', 'foo bar', 'a.txt']);
  assert.deepEqual(tokenizeCommand("grep 'x y' a.txt"), ['grep', 'x y', 'a.txt']);
  assert.deepEqual(tokenizeCommand('  cat   a.txt  '), ['cat', 'a.txt']);
});

test('tokenizeCommand：拒绝 shell 元字符', () => {
  assert.throws(() => tokenizeCommand('cat a | wc'), (e) => e.message.includes('元字符'));
  assert.throws(() => tokenizeCommand('cat a; ls'), (e) => e.message.includes('元字符'));
  assert.throws(() => tokenizeCommand('cat a > b'), (e) => e.message.includes('元字符'));
  assert.throws(() => tokenizeCommand('cat a && ls'), (e) => e.message.includes('元字符'));
  assert.throws(() => tokenizeCommand('echo ' + String.fromCharCode(36) + 'HOME'), (e) => e.message.includes('元字符'));
});

test('tokenizeCommand：空命令与未闭合引号', () => {
  assert.throws(() => tokenizeCommand('   '), (e) => e.message.includes('为空'));
  assert.throws(() => tokenizeCommand('cat "abc'), (e) => e.message.includes('引号未闭合'));
});

test('checkShellCommand：只读命令通过，解释器/壳/网络一律拒绝（P0-1）', () => {
  const runDir = '/runs/r1/artifacts';
  // 只读查询命令照常放行
  assert.deepEqual(checkShellCommand('cat a.txt', { runDir }), ['cat', 'a.txt']);
  assert.deepEqual(checkShellCommand('wc -l a.txt', { runDir }), ['wc', '-l', 'a.txt']);
  // 解释器与壳：白名单收紧后被拒（这是 P0-1 的核心断言）
  assert.throws(() => checkShellCommand('node -e "1"', { runDir }), (e) => e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('python3 -c "1"', { runDir }), (e) => e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('bash -c ls', { runDir }), (e) => e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('sh -c ls', { runDir }), (e) => e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('rm -rf /', { runDir }), (e) => e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('curl http://x', { runDir }), (e) => e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('foobar x', { runDir }), (e) => e.message.includes('不在白名单'));
  // 绝对路径可执行文件不接受（必须走 PATH）
  assert.throws(() => checkShellCommand('/bin/cat x', { runDir }), (e) => e.message.includes('PATH'));
  // 参数：.. 拒绝、绝对路径必须落在本次 run 的 artifacts 内
  assert.throws(() => checkShellCommand('cat ../secret', { runDir }), (e) => e.message.includes('..'));
  assert.throws(() => checkShellCommand('cat /etc/passwd', { runDir }), (e) => e.message.includes('artifacts'));
  assert.deepEqual(checkShellCommand('cat ' + runDir + '/a.txt', { runDir }), ['cat', runDir + '/a.txt']);
});

test('checkShellCommand：git 只放行只读子命令，危险参数被拒（P0-1）', () => {
  const runDir = '/runs/r1/artifacts';
  assert.deepEqual(checkShellCommand('git status', { runDir }), ['git', 'status']);
  assert.deepEqual(checkShellCommand('git log -n 5', { runDir }), ['git', 'log', '-n', '5']);
  // 写操作 / 网络子命令不在只读表里
  assert.throws(() => checkShellCommand('git push', { runDir }), (e) => e.message.includes('只读白名单'));
  assert.throws(() => checkShellCommand('git commit -m x', { runDir }), (e) => e.message.includes('只读白名单'));
  // -c / 连写 / -C 能改写配置或欺骗子命令 → 危险参数拒绝
  assert.throws(() => checkShellCommand('git -c core.pager=evil log', { runDir }), (e) => e.message.includes('危险参数') || e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('git -ccore.pager=evil log', { runDir }), (e) => e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('git -C log push', { runDir }), (e) => e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('git --exec-path=/tmp log', { runDir }), (e) => e.message.includes('被拒绝'));
  assert.throws(() => checkShellCommand('./cat a.txt', { runDir }), (e) => e.message.includes('PATH'));
  assert.throws(() => checkShellCommand('cat --file=/etc/passwd', { runDir }), (e) => e.message.includes('artifacts'));
  assert.throws(() => checkShellCommand('cat ~/secret', { runDir }), (e) => e.message.includes('家目录'));
});

test('shellEnv：剥掉疑似凭据变量，保留常规变量', () => {
  const env = shellEnv({ PATH: '/bin', HOME: '/h', DSH_DAG_API_KEY: 'sk-1', AWE_API_KEY: 'sk-2', MY_TOKEN: 't', DB_PASSWORD: 'p' });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.HOME, '/h');
  assert.equal(env.DSH_DAG_API_KEY, undefined);
  assert.equal(env.AWE_API_KEY, undefined);
  assert.equal(env.MY_TOKEN, undefined);
  assert.equal(env.DB_PASSWORD, undefined);
});

test('normalizeNode：shell 节点模型固定 (shell)、不 failover、单尝试', () => {
  const n = normalizeNode({ id: 'SH', kind: 'shell', command: 'cat a.txt' }, 0);
  assert.equal(n.kind, 'shell');
  assert.equal(n.model, '(shell)');
  assert.equal(n.failover, false);
  assert.equal(n.redundant, 1);
  assert.equal(n.prompt, 'cat a.txt');
  assert.equal(n.outputContract, null);
  assert.throws(() => normalizeNode({ id: 'SH2', kind: 'shell' }, 1), (e) => e.message.includes('必须给 command'));
  assert.throws(() => normalizeNode({ id: 'X', kind: 'nope', model: 'm', prompt: 'p' }, 2), (e) => e.message.includes('kind must be'));
});

test('estimateCalls：shell 节点不消耗模型调用', () => {
  const dag = normalizeDag({ nodes: [
    { id: 'A', model: 'm', prompt: 'p' },
    { id: 'S', kind: 'shell', command: 'cat a.txt' },
  ] });
  assert.equal(estimateCalls(dag), 1);
  assert.equal(LIMITS.timeoutShellMs, 120000);
  assert.equal(LIMITS.shellOutMaxChars, 32000);
});

test('runShellCommand：正常退出捕获 stdout', async () => {
  const cwd = await tmp('dsh-shell-cwd-');
  try {
    await writeFile(join(cwd, 'payload.txt'), 'HELLO-SHELL' + String.fromCharCode(10), 'utf8');
    const res = await runShellCommand(['cat', 'payload.txt'], { cwd, timeoutMs: 30000 });
    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.ok(String(res.stdout).includes('HELLO-SHELL'));
  } finally { await cleanup(cwd); }
});

test('runShellCommand：非零退出码如实回报', async () => {
  const cwd = await tmp('dsh-shell-cwd-');
  try {
    const res = await runShellCommand(['cat', 'no-such-file.txt'], { cwd, timeoutMs: 30000 });
    assert.notEqual(res.exitCode, 0);
    assert.ok(String(res.stderr).length > 0, 'stderr 应带上失败原因');
  } finally { await cleanup(cwd); }
});

test('runShellCommand：超时被强杀并标 SHELL_TIMEOUT', async () => {
  const cwd = await tmp('dsh-shell-cwd-');
  try {
    const res = await runShellCommand(['sleep', '5'], { cwd, timeoutMs: 400 });
    assert.equal(res.timedOut, true);
    assert.equal(res.code, 'SHELL_TIMEOUT');
  } finally { await cleanup(cwd); }
});

test('executeShellNode：命令被拒 → failed / SHELL_REJECTED，不抛异常', async () => {
  const cwd = await tmp('dsh-shell-cwd-');
  try {
    const env = await executeShellNode({ id: 'X', command: 'rm -rf /tmp/whatever' }, { workDir: cwd });
    assert.equal(env.status, 'failed');
    assert.equal(env.errorCode, 'SHELL_REJECTED');
    assert.equal(env.output, '');
    assert.ok(env.error.includes('被拒绝'));
  } finally { await cleanup(cwd); }
});

test('executeShellNode：解释器命令在节点层也被拒（P0-1 端到端）', async () => {
  const cwd = await tmp('dsh-shell-cwd-');
  try {
    const env = await executeShellNode({ id: 'I', command: 'node -e "console.log(1)"' }, { workDir: cwd });
    assert.equal(env.status, 'failed');
    assert.equal(env.errorCode, 'SHELL_REJECTED');
    assert.ok(env.error.includes('被拒绝'));
  } finally { await cleanup(cwd); }
});

test('executeShellNode：成功时信封与 text 节点同形', async () => {
  const cwd = await tmp('dsh-shell-cwd-');
  try {
    await writeFile(join(cwd, 'a.txt'), 'ONE', 'utf8');
    const env = await executeShellNode({ id: 'S', command: 'cat a.txt', timeoutMs: 30000 }, { workDir: cwd });
    assert.equal(env.status, 'ok');
    assert.equal(env.kind, 'shell');
    assert.equal(env.model, '(shell)');
    assert.equal(env.shellMeta.exitCode, 0);
    assert.ok(env.output.includes('ONE'));
    assert.equal(typeof env.elapsed, 'number');
  } finally { await cleanup(cwd); }
});

test('runDag 端到端：shell 产物进下游 prompt，且不计入调用数', async () => {
  const runsRoot = await tmp('dsh-shell-run-');
  try {
    const dag = normalizeDag({ task: 'shell 到 text', nodes: [
      { id: 'SH', kind: 'shell', command: 'printf SHELL-PAYLOAD42' },
      { id: 'TXT', model: 'fake/x', prompt: '读上游', deps: ['SH'] },
    ] });
    const gateway = fakeGateway({ 'fake/x': 'done' });
    const result = await runDag({ dag, gateway, runsRoot, runId: 'shell-e2e-1', pool: ['fake/x'] });
    assert.equal(result.status, 'done');
    assert.equal(result.nodes.SH.status, 'ok');
    assert.ok(result.nodes.SH.output.includes('SHELL-PAYLOAD42'));
    assert.equal(result.spent, 1);
    assert.ok(gateway.calls[0].messages[1].content.includes('SHELL-PAYLOAD42'));
  } finally { await cleanup(runsRoot); }
});

test('runDag 端到端：shell 节点失败 → done-with-failures，下游照跑，汇总有审计段', async () => {
  const runsRoot = await tmp('dsh-shell-run-');
  try {
    const dag = normalizeDag({ task: 'shell 失败', nodes: [
      { id: 'SHX', kind: 'shell', command: 'rm -rf build' },
      { id: 'TXT2', model: 'fake/y', prompt: '继续', deps: ['SHX'] },
    ] });
    const gateway = fakeGateway({ 'fake/y': 'still-ok' });
    const result = await runDag({ dag, gateway, runsRoot, runId: 'shell-e2e-2', pool: ['fake/y'] });
    assert.equal(result.status, 'done-with-failures');
    assert.equal(result.nodes.SHX.status, 'failed');
    assert.equal(result.nodes.SHX.errorCode, 'SHELL_REJECTED');
    assert.equal(result.nodes.TXT2.status, 'ok');
    const manifest = await readManifest(runsRoot, 'shell-e2e-2');
    assert.equal(manifest.status, 'done-with-failures');
    const summary = renderSummary(result, dag);
    assert.ok(summary.includes('shell 节点（已执行的命令，可审计）'));
    assert.ok(summary.includes('rm -rf build'));
  } finally { await cleanup(runsRoot); }
});

test('runDag 端到端：shell 超时 → SHELL_TIMEOUT', async () => {
  const runsRoot = await tmp('dsh-shell-run-');
  try {
    const dag = normalizeDag({ nodes: [
      { id: 'SLOW', kind: 'shell', command: 'sleep 8', timeoutMs: 400 },
    ] });
    const gateway = fakeGateway({});
    const result = await runDag({ dag, gateway, runsRoot, runId: 'shell-e2e-3', pool: [] });
    assert.equal(result.nodes.SLOW.status, 'failed');
    assert.equal(result.nodes.SLOW.errorCode, 'SHELL_TIMEOUT');
  } finally { await cleanup(runsRoot); }
});

test('runDag 端到端：超长 stdout 截断并自动落盘 artifact', async () => {
  const runsRoot = await tmp('dsh-shell-run-');
  try {
    // 用预置大文件 + cat 造超长输出（解释器已不可用，不能再 node -e 打印）。
    // 文件放在本次 run 的 artifacts 目录里：shell 节点的 cwd 就是它，
    // 用相对路径既过安检（绝对路径必须落在 artifacts 内）又最贴近真实用法。
    const { mkdir } = await import('node:fs/promises');
    const paths0 = runPaths(runsRoot, 'shell-e2e-4');
    await mkdir(paths0.artifactsDir, { recursive: true });
    await writeFile(join(paths0.artifactsDir, 'big.txt'), 'A'.repeat(40000), 'utf8');
    const dag = normalizeDag({ nodes: [{ id: 'BIG', kind: 'shell', command: 'cat big.txt' }] });
    const gateway = fakeGateway({});
    const result = await runDag({ dag, gateway, runsRoot, runId: 'shell-e2e-4', pool: [] });
    const env = result.nodes.BIG;
    assert.equal(env.status, 'ok');
    assert.ok(env.output.length <= LIMITS.shellOutMaxChars + 200);
    assert.ok(env.artifact && env.artifact.file, 'long output should be persisted as artifact');
    const paths = runPaths(runsRoot, 'shell-e2e-4');
    assert.ok(env.artifact.file.startsWith('artifacts/'));
    assert.ok(paths.artifactsDir.length > 0);
  } finally { await cleanup(runsRoot); }
});
