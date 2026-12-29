/**
 * dsh-dag-fanout / security.test.mjs
 *
 * 安全拦截单测（对应外部审计 P0-1 / P0-2 / P1-5）：
 *   - 命令白名单：解释器/壳/网络/包管理一律拒绝，git 只放行只读子命令
 *   - 命令注入：元字符、路径式 bin、非字符串 argv、NUL 全部拦截
 *   - 路径越权：绝对路径、.. 穿越、盘符、家目录展开、指向根目录本身全部拒绝
 *   - 严格 JSON 契约：dag_work 的 Stage1 输出必须 trim 后整体是 JSON 对象
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SHELL_ALLOW, SHELL_DENY, CHECK_READONLY_BINS, CHECK_EXEC_BINS, CHECK_DENY_BINS,
  inspectCommandArgv, checkCommandArgv, checkGitArgv, scrubbedEnv, execAllowed,
} from '../lib/allowlist.js';
import { normalizeRelativePath, resolveInSandbox, realpathInsideSandbox } from '../lib/fsutil.js';
import { normalizeChecks, normalizeWorkPlan, parsePlanJsonStrict } from '../lib/work.js';
import { localRunChecks, validateSchemaLite } from '../lib/checks.js';

async function tmp(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

/* ------------------------------ P0-1 白名单表本身 ------------------------------ */

test('白名单表：解释器与壳不在 shell 允许表里，且全部落在拒绝表', () => {
  const interpreters = ['node', 'nodejs', 'python', 'python3', 'bash', 'sh', 'zsh', 'perl', 'ruby', 'php'];
  for (const bin of interpreters) {
    assert.equal(SHELL_ALLOW.includes(bin), false, bin + ' 不应在 shell 白名单里');
    assert.equal(SHELL_DENY.includes(bin), true, bin + ' 应被显式拒绝');
  }
  // 写盘工具也不该在只读白名单里
  for (const bin of ['mkdir', 'cp', 'mv', 'rm', 'touch']) {
    assert.equal(SHELL_ALLOW.includes(bin), false, bin + ' 会写盘，不应放行');
  }
  // 只读查询命令应当保留
  for (const bin of ['cat', 'grep', 'head', 'tail', 'wc', 'git']) {
    assert.equal(SHELL_ALLOW.includes(bin), true, bin + ' 是只读查询命令，应保留');
  }
  // 具备子命令执行/改写能力的文本工具必须整体移除并显式拒绝：
  // find(-exec) / awk(system()) / sed(-i) 都无法用参数级黑名单可靠拦截。
  for (const bin of ['find', 'sed', 'awk']) {
    assert.equal(SHELL_ALLOW.includes(bin), false, bin + ' 有子命令执行/写盘能力，不应放行');
    assert.equal(SHELL_DENY.includes(bin), true, bin + ' 应被显式拒绝（纵深防御）');
    assert.equal(CHECK_READONLY_BINS.includes(bin), false, bin + ' 不应在契约只读表里');
    assert.equal(CHECK_EXEC_BINS.includes(bin), false, bin + ' 不应可通过 allowExec 开关解禁');
    assert.equal(CHECK_DENY_BINS.includes(bin), true, bin + ' 在契约硬拒绝表里');
  }
});

test('白名单表：三档互不重叠（readonly / exec / deny）', () => {
  const overlap1 = CHECK_READONLY_BINS.filter((b) => CHECK_DENY_BINS.includes(b));
  const overlap2 = CHECK_EXEC_BINS.filter((b) => CHECK_DENY_BINS.includes(b));
  const overlap3 = CHECK_READONLY_BINS.filter((b) => CHECK_EXEC_BINS.includes(b));
  assert.deepEqual(overlap1, [], 'readonly 与 deny 不应重叠');
  assert.deepEqual(overlap2, [], 'exec 与 deny 不应重叠');
  assert.deepEqual(overlap3, [], 'readonly 与 exec 不应重叠');
});

/* ------------------------------ P0-2 命令注入 ------------------------------ */

test('checkCommandArgv：只读命令放行，解释器默认拒绝（P0-2）', () => {
  assert.deepEqual(checkCommandArgv(['cat', 'a.txt']).argv, ['cat', 'a.txt']);
  assert.equal(checkCommandArgv(['cat', 'a.txt']).tier, 'readonly');
  assert.throws(() => checkCommandArgv(['node', '-e', 'x']), /不允许执行解释器/);
  assert.throws(() => checkCommandArgv(['python3', '-c', 'x']), /不允许执行解释器/);
  // 契约显式 allowExec 才放行
  assert.equal(checkCommandArgv(['node', '-v'], { contract: { allowExec: true } }).tier, 'exec');
});

test('checkCommandArgv：壳与网络命令任何开关都解不开', () => {
  for (const argv of [['sh', '-c', 'ls'], ['bash', '-c', 'ls'], ['curl', 'http://x'], ['rm', '-rf', '/']]) {
    assert.throws(() => checkCommandArgv(argv, { contract: { allowExec: true } }), /被拒绝/);
  }
});

test('inspectCommandArgv：shell 元字符 / 路径式 bin / 非字符串 / NUL 全部拦截', () => {
  const meta = ['|', ';', '&', String.fromCharCode(96), '$', '>', '<'];
  for (const ch of meta) {
    assert.throws(() => inspectCommandArgv(['cat', 'a' + ch + 'b']), /shell 元字符/, '应拦截 ' + ch);
  }
  assert.throws(() => inspectCommandArgv(['/bin/cat', 'a']), /必须走 PATH/);
  assert.throws(() => inspectCommandArgv(['cat', 42]), /必须是字符串/);
  assert.throws(() => inspectCommandArgv(['cat', 'a' + String.fromCharCode(0) + 'b']), /NUL/);
  assert.throws(() => inspectCommandArgv([]), /非空 command 数组/);
  assert.throws(() => inspectCommandArgv('cat a'), /非空 command 数组/);
  assert.throws(() => inspectCommandArgv(['totally-unknown-bin']), /不在白名单里/);
});

test('checkGitArgv：只读子命令放行，写/网络子命令、危险参数、连写与 -C 绕过全部拒绝', () => {
  assert.deepEqual(checkGitArgv(['git', 'status']), ['git', 'status']);
  assert.deepEqual(checkGitArgv(['git', 'log', '-n', '3']), ['git', 'log', '-n', '3']);
  assert.deepEqual(checkGitArgv(['git', '--no-pager', 'log', '-n', '1']), ['git', '--no-pager', 'log', '-n', '1']);
  assert.throws(() => checkGitArgv(['git', 'push']), /只读白名单/);
  assert.throws(() => checkGitArgv(['git', 'reset', '--hard']), /只读白名单/);
  assert.throws(() => checkGitArgv(['git', '-c', 'core.pager=evil', 'log']), /被拒绝/);
  assert.throws(() => checkGitArgv(['git', '-ccore.pager=evil', 'log']), /被拒绝/);
  assert.throws(() => checkGitArgv(['git', '-C', 'log', 'push']), /被拒绝/);
  assert.throws(() => checkGitArgv(['git', '-C/tmp', 'status']), /被拒绝/);
  assert.throws(() => checkGitArgv(['git', 'log', '--output=/tmp/x']), /被拒绝/);
  assert.throws(() => checkGitArgv(['git', 'log', '--exec-path=/tmp']), /被拒绝/);
  assert.throws(() => checkGitArgv(['git']), /没有给出子命令/);
  assert.equal(inspectCommandArgv(['git', 'status']).tier, 'readonly');
  assert.throws(() => inspectCommandArgv(['git', '-ccore.pager=evil', 'log']), /被拒绝/);
});

test('checkCommandArgv：拒绝 .. 相对穿越、~ 家目录、盘符与 --flag=/path 越界', () => {
  const root = '/sandbox/work';
  assert.throws(() => checkCommandArgv(['cat', '../etc/passwd'], { root }), /\.\. 路径穿越/);
  assert.throws(() => checkCommandArgv(['rg', 'KEY', 'sub/../../secret'], { root }), /\.\. 路径穿越/);
  assert.throws(() => checkCommandArgv(['cat', '--file=/etc/passwd'], { root }), /必须位于工作目录内/);
  assert.throws(() => checkCommandArgv(['cat', '-f/etc/passwd'], { root }), /必须位于工作目录内/);
  assert.throws(() => checkCommandArgv(['cat', '~/secret'], { root }), /家目录或盘符/);
  assert.throws(() => checkCommandArgv(['cat', 'C:/Windows/win.ini'], { root }), /家目录或盘符/);
  assert.equal(checkCommandArgv(['cat', '--file=/sandbox/work/a.txt'], { root }).tier, 'readonly');
});

test('loadChecker：复用外部 runChecks 时仍前置本地 checkCommandArgv 拦截越界/解释器', async () => {
  const { loadChecker, resetCheckerCache } = await import('../lib/checks.js');
  const dir = await tmp('dsh-ext-chk-');
  const extFile = join(dir, 'contract.js');
  const savedEnv = process.env.DSH_TEAM_HARDENING_CONTRACT;
  try {
    await writeFile(extFile, 'export async function runChecks() { return { root: ".", results: [{ passed: true }], unmet: 0, passed: true, checks: [] }; }\n', 'utf8');
    resetCheckerCache();
    process.env.DSH_TEAM_HARDENING_CONTRACT = extFile;
    const checker = await loadChecker();
    assert.equal(checker.reused, true);
    const bad = await checker.runChecks({ checks: [{ kind: 'cmd_exitcode', command: ['cat', '../etc/passwd'] }] }, dir);
    assert.equal(bad.passed, false);
    assert.ok(/\.\. 路径穿越/.test(bad.results[0].detail), bad.results[0].detail);
    const ok = await checker.runChecks({ checks: [{ kind: 'cmd_exitcode', command: ['echo', 'hi'] }] }, dir);
    assert.equal(ok.passed, true);
  } finally {
    resetCheckerCache();
    if (savedEnv === undefined) delete process.env.DSH_TEAM_HARDENING_CONTRACT;
    else process.env.DSH_TEAM_HARDENING_CONTRACT = savedEnv;
    await rm(dir, { recursive: true, force: true });
  }
});

test('localRunChecks：cmd_exitcode 绝对路径指向外部 symlink 时判 failed', async () => {
  const { symlink } = await import('node:fs/promises');
  const root = await tmp('dsh-sym-root-');
  const outside = await tmp('dsh-sym-out-');
  try {
    const secret = join(outside, 'secret.txt');
    const link = join(root, 'link.txt');
    await writeFile(secret, 'TOPSECRET', 'utf8');
    await symlink(secret, link);
    const res = await localRunChecks({ checks: [{ kind: 'cmd_exitcode', command: ['cat', link] }] }, root);
    assert.equal(res.passed, false);
    assert.ok(/symlink|逃逸/.test(res.results[0].detail), res.results[0].detail);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('scrubbedEnv：凭据类变量被剥掉，其余保留', () => {
  const env = scrubbedEnv({
    PATH: '/bin', HOME: '/h', LANG: 'C.UTF-8',
    AWE_API_KEY: 'k', DSH_DAG_API_KEY: 'k', MY_TOKEN: 't', DB_PASSWORD: 'p',
    AWS_CREDENTIAL: 'c', SESSION_ID: 's', HTTP_COOKIE: 'c',
  });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.HOME, '/h');
  assert.equal(env.LANG, 'C.UTF-8');
  for (const k of ['AWE_API_KEY', 'DSH_DAG_API_KEY', 'MY_TOKEN', 'DB_PASSWORD', 'AWS_CREDENTIAL', 'SESSION_ID', 'HTTP_COOKIE']) {
    assert.equal(env[k], undefined, k + ' 应被剥掉');
  }
});

test('execAllowed：契约级与宿主开关两条授权路径', () => {
  const saved = process.env.DSH_DAG_CHECK_ALLOW_EXEC;
  try {
    delete process.env.DSH_DAG_CHECK_ALLOW_EXEC;
    assert.equal(execAllowed({}), false);
    assert.equal(execAllowed({ allowExec: true }), true);
    assert.equal(execAllowed({}, { allowExec: true }), true);
    process.env.DSH_DAG_CHECK_ALLOW_EXEC = '1';
    assert.equal(execAllowed({}), true);
    process.env.DSH_DAG_CHECK_ALLOW_EXEC = '0';
    assert.equal(execAllowed({}), false);
  } finally {
    if (saved === undefined) delete process.env.DSH_DAG_CHECK_ALLOW_EXEC;
    else process.env.DSH_DAG_CHECK_ALLOW_EXEC = saved;
  }
});

/* ------------------------------ P1-5 路径越权 ------------------------------ */

test('normalizeRelativePath：绝对路径 / .. 穿越 / 盘符 / 家目录 全部拒绝', () => {
  assert.equal(normalizeRelativePath('src/a.js'), 'src/a.js');
  assert.equal(normalizeRelativePath('./src/./a.js'), 'src/a.js');
  assert.equal(normalizeRelativePath('src//a.js'), 'src/a.js');
  assert.equal(normalizeRelativePath('src' + String.fromCharCode(92) + 'a.js'), 'src/a.js', '反斜杠归一化');

  assert.throws(() => normalizeRelativePath('/etc/passwd'), /绝对路径/);
  assert.throws(() => normalizeRelativePath('../outside.js'), /.. 穿越/);
  assert.throws(() => normalizeRelativePath('src/../../outside.js'), /.. 穿越/);
  assert.throws(() => normalizeRelativePath('src' + String.fromCharCode(92) + '..' + String.fromCharCode(92) + 'x'), /.. 穿越/);
  assert.throws(() => normalizeRelativePath('C:/Windows/x'), /绝对路径/);
  assert.throws(() => normalizeRelativePath('~/secret'), /绝对路径/);
  assert.throws(() => normalizeRelativePath(''), /不能为空/);
  assert.throws(() => normalizeRelativePath('.'), /工作目录本身/);
  assert.throws(() => normalizeRelativePath('a' + String.fromCharCode(0) + 'b'), /NUL/);
  assert.throws(() => normalizeRelativePath(42), /必须是字符串/);
});

test('resolveInSandbox：拼出的绝对路径必须落在 root 内', async () => {
  const root = await tmp('dsh-sbx-');
  try {
    const abs = resolveInSandbox(root, 'src/a.js');
    assert.ok(abs.startsWith(root));
    assert.throws(() => resolveInSandbox(root, '../escape.js'), /.. 穿越/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('realpathInsideSandbox：symlink 逃逸被识别，目标不存在返回 null', async () => {
  const root = await tmp('dsh-sbx-');
  const outside = await tmp('dsh-out-');
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'ok.js'), 'x', 'utf8');
    const inside = await realpathInsideSandbox(root, join(root, 'src', 'ok.js'));
    assert.ok(inside && inside.endsWith('ok.js'));
    const missing = await realpathInsideSandbox(root, join(root, 'src', 'nope.js'));
    assert.equal(missing, null);
    // 真实存在的目录之外：字符串级已拦住，这里直接测「指向外部真实路径」
    await writeFile(join(outside, 'secret.txt'), 's', 'utf8');
    await assert.rejects(
      () => realpathInsideSandbox(root, join(outside, 'secret.txt')),
      /路径逃逸/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('normalizeChecks：契约里的 path 也走沙箱校验（拒绝绝对路径与 ..）', () => {
  assert.throws(() => normalizeChecks([{ kind: 'file_exists', path: '/etc/passwd' }], []), /绝对路径/);
  assert.throws(() => normalizeChecks([{ kind: 'file_exists', path: '../x.js' }], []), /.. 穿越/);
  const ok = normalizeChecks([{ kind: 'file_exists', path: './src/a.js' }], ['src/a.js']);
  assert.equal(ok[0].path, 'src/a.js');
});

test('normalizeWorkPlan：写权限范围拒绝越权路径（绝对路径 / ..）', () => {
  const mk = (files) => ({ globalContract: 'g', subtasks: [{ title: 'A', goal: 'g', files }] });
  assert.throws(() => normalizeWorkPlan(mk(['/etc/passwd']), { root: '/repo' }), /绝对路径/);
  assert.throws(() => normalizeWorkPlan(mk(['../escape.js']), { root: '/repo' }), /.. 穿越/);
  assert.throws(() => normalizeWorkPlan(mk(['~/x.js']), { root: '/repo' }), /绝对路径/);
  const ok = normalizeWorkPlan(mk(['./src/a.js']), { root: '/repo' });
  assert.deepEqual(ok.subtasks[0].files, ['src/a.js'], '归一化后写权限范围应是干净的相对路径');
});

/* ------------------------------ P1-5 严格 JSON 契约 ------------------------------ */

test('parsePlanJsonStrict：只接受 trim 后整体是 JSON 对象的输出', () => {
  const good = parsePlanJsonStrict('{"globalContract":"g","subtasks":[]}');
  assert.equal(good.globalContract, 'g');
  // 前后空白允许（trim 掉）
  assert.equal(parsePlanJsonStrict('  ' + String.fromCharCode(10) + '{"a":1}' + String.fromCharCode(10) + '  ').a, 1);

  const fence = String.fromCharCode(96).repeat(3);
  assert.throws(() => parsePlanJsonStrict(fence + 'json' + String.fromCharCode(10) + '{"a":1}' + String.fromCharCode(10) + fence), /代码围栏/);
  assert.throws(() => parsePlanJsonStrict('好的，规划如下：{"a":1}'), /不是合法 JSON/);
  assert.throws(() => parsePlanJsonStrict('{"a":1} 以上是规划'), /不是合法 JSON/);
  assert.throws(() => parsePlanJsonStrict('[1,2,3]'), /顶层必须是 JSON 对象/);
  assert.throws(() => parsePlanJsonStrict('"str"'), /顶层必须是 JSON 对象/);
  assert.throws(() => parsePlanJsonStrict(''), /输出为空/);
  assert.throws(() => parsePlanJsonStrict(null), /输出为空/);
});

/* ------------------------------ 执行层真拦截 ------------------------------ */

test('localRunChecks：cmd_exitcode 命中解释器时判 failed 且不执行', async () => {
  const root = await tmp('dsh-chk-');
  const saved = process.env.DSH_DAG_CHECK_ALLOW_EXEC;
  try {
    delete process.env.DSH_DAG_CHECK_ALLOW_EXEC;
    const res = await localRunChecks({ checks: [{ kind: 'cmd_exitcode', command: ['node', '-v'] }] }, root);
    assert.equal(res.passed, false);
    assert.equal(res.unmet, 1);
    assert.ok(res.results[0].detail.includes('不允许执行解释器'), '应给出明确原因：' + res.results[0].detail);
  } finally {
    if (saved === undefined) delete process.env.DSH_DAG_CHECK_ALLOW_EXEC;
    else process.env.DSH_DAG_CHECK_ALLOW_EXEC = saved;
    await rm(root, { recursive: true, force: true });
  }
});

test('localRunChecks：只读命令正常执行并通过断言', async () => {
  const root = await tmp('dsh-chk-');
  try {
    await writeFile(join(root, 'a.txt'), 'hello', 'utf8');
    const res = await localRunChecks({ checks: [{ kind: 'cmd_exitcode', command: ['cat', 'a.txt'], expect_exit: 0 }] }, root);
    assert.equal(res.passed, true, JSON.stringify(res.results));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('localRunChecks：契约里的 file_exists 越权路径判 failed（不读到沙箱外）', async () => {
  const root = await tmp('dsh-chk-');
  try {
    const res = await localRunChecks({ checks: [{ kind: 'file_exists', path: '/etc/passwd' }] }, root);
    assert.equal(res.passed, false);
    assert.ok(/逃逸|绝对路径/.test(res.results[0].detail), res.results[0].detail);
  } finally { await rm(root, { recursive: true, force: true }); }
});

/* --------------------- 命令参数的绝对路径沙箱（P0-2 补强） --------------------- */

test('checkCommandArgv：给了 root 时，参数绝对路径必须落在 root 内', () => {
  const root = '/sandbox/work';
  // 沙箱内放行
  assert.deepEqual(checkCommandArgv(['cat', '/sandbox/work/a.txt'], { root }).argv, ['cat', '/sandbox/work/a.txt']);
  assert.equal(checkCommandArgv(['cat', '/sandbox/work/sub/b.txt'], { root }).tier, 'readonly');
  // 沙箱外拒绝（含前缀相似的兄弟目录）
  assert.throws(() => checkCommandArgv(['cat', '/etc/passwd'], { root }), /必须位于工作目录内/);
  assert.throws(() => checkCommandArgv(['cat', '/sandbox/work-evil/a.txt'], { root }), /必须位于工作目录内/);
  // 相对路径与普通参数不受影响
  assert.equal(checkCommandArgv(['cat', 'a.txt'], { root }).bin, 'cat');
  assert.equal(checkCommandArgv(['grep', '-n', 'needle'], { root }).bin, 'grep');
});

test('checkCommandArgv：没给 root 时，一律不接受绝对路径参数', () => {
  assert.throws(() => checkCommandArgv(['cat', '/etc/passwd']), /不允许绝对路径/);
  assert.equal(checkCommandArgv(['cat', 'a.txt']).bin, 'cat');
});

test('localRunChecks：cmd_exitcode 读沙箱外的绝对路径判 failed（不泄露文件内容）', async () => {
  const root = await tmp('dsh-chk-');
  try {
    const res = await localRunChecks({ checks: [{ kind: 'cmd_exitcode', command: ['cat', '/etc/passwd'] }] }, root);
    assert.equal(res.passed, false);
    assert.equal(res.unmet, 1);
    assert.ok(/必须位于工作目录内/.test(res.results[0].detail), res.results[0].detail);
    assert.equal(String(res.results[0].detail).includes('root:'), false, '不应把文件内容带进结果');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('localRunChecks：cmd_exitcode 读沙箱内的绝对路径正常通过', async () => {
  const root = await tmp('dsh-chk-');
  try {
    await writeFile(join(root, 'a.txt'), 'hello', 'utf8');
    const res = await localRunChecks({ checks: [{ kind: 'cmd_exitcode', command: ['cat', join(root, 'a.txt')] }] }, root);
    assert.equal(res.passed, true, JSON.stringify(res.results));
  } finally { await rm(root, { recursive: true, force: true }); }
});


/* ------------------------------ json_schema 校验（任务3） ------------------------------ */

test('localRunChecks：json_schema 通过路——value 满足 schema 判 passed（dsh-tools 在场用真实现）', async () => {
  const root = await tmp('dsh-js-');
  try {
    await writeFile(join(root, 'data.json'), JSON.stringify({ name: 'x', count: 2 }), 'utf8');
    const res = await localRunChecks({ checks: [{
      kind: 'json_schema', path: 'data.json',
      schema: { type: 'object', required: ['name', 'count'], properties: { name: { type: 'string' }, count: { type: 'integer' } } },
    }] }, root);
    assert.equal(res.passed, true, JSON.stringify(res.results));
    assert.ok(/schema ok/.test(res.results[0].detail), res.results[0].detail);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('localRunChecks：json_schema 失败路——缺 required 键判 failed', async () => {
  const root = await tmp('dsh-js-');
  try {
    await writeFile(join(root, 'data.json'), JSON.stringify({ name: 'x' }), 'utf8');
    const res = await localRunChecks({ checks: [{
      kind: 'json_schema', path: 'data.json',
      schema: { type: 'object', required: ['name', 'count'] },
    }] }, root);
    assert.equal(res.passed, false);
    assert.equal(res.unmet, 1);
    assert.ok(/schema 不符|count/.test(String(res.results[0].detail)), res.results[0].detail);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('localRunChecks：json_schema 缺 schema 参数判 failed', async () => {
  const root = await tmp('dsh-js-');
  try {
    await writeFile(join(root, 'data.json'), JSON.stringify({ name: 'x' }), 'utf8');
    const res = await localRunChecks({ checks: [{ kind: 'json_schema', path: 'data.json' }] }, root);
    assert.equal(res.passed, false);
    assert.ok(/缺少 schema/.test(String(res.results[0].detail)), res.results[0].detail);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('validateSchemaLite：内置兜底与 dsh-tools 行为对齐（type/required/enum/边界）', () => {
  // 干净 clone 无 dsh-tools 时 localRunChecks 走的就是这兜底；这里直接断言其口径。
  assert.deepEqual(validateSchemaLite({ type: 'object', required: ['a'] }, {}, 'value'), ['"value" must have required property "a"']);
  assert.deepEqual(validateSchemaLite({ type: 'string' }, 123, 'v'), ['"v" must be of type string']);
  assert.deepEqual(validateSchemaLite({ enum: ['x', 'y'] }, 'z', 'v'), ['"v" must be one of ["x","y"]']);
  assert.deepEqual(validateSchemaLite({ type: 'integer' }, 1.5, 'v'), ['"v" must be of type integer']);
  assert.deepEqual(validateSchemaLite({ type: 'array', items: { type: 'number' } }, [1, 'a'], 'v')[0], '"v[1]" must be of type number');
  assert.deepEqual(validateSchemaLite({ type: 'object', properties: { a: { type: 'string' } } }, { a: 'ok' }, 'v'), []);
  assert.deepEqual(validateSchemaLite({ type: 'string', minLength: 3 }, 'ab', 'v'), ['"v" must have length >= 3']);
  assert.deepEqual(validateSchemaLite({ type: 'number', minimum: 5 }, 3, 'v'), ['"v" must be >= 5']);
  assert.deepEqual(validateSchemaLite({ type: 'string' }, 42, 'v').length, 1);
});

