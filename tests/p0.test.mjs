// 运行：node --test tests/p0.test.mjs
// 用途：覆盖 errors、credentials 与 fsutil 模块的 P0 核心行为。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  AppError,
  ERROR_CODES,
  isRetryable,
  redactSecret,
  toAppError,
} from '../lib/errors.js';
import {
  unquote,
  parseCredentialsYaml,
  parseCordisConfig,
  pickGateway,
  maskSecret,
} from '../lib/credentials.js';
import {
  SAFE_ID_RE,
  safeId,
  safeJoin,
  ensureDir,
  atomicWriteJson,
  readJsonOrNull,
} from '../lib/fsutil.js';

test('isRetryable 将 429、500、503 识别为可重试', () => {
  assert.equal(isRetryable({ status: 429 }), true);
  assert.equal(isRetryable({ status: 500 }), true);
  assert.equal(isRetryable({ status: 503 }), true);
});

test('isRetryable 将 TIMEOUT 与 ABORTED 识别为不可重试', () => {
  assert.equal(isRetryable({ code: 'TIMEOUT' }), false);
  assert.equal(isRetryable({ code: 'ABORTED' }), false);
});

test('isRetryable 处理网络错误、空输入和普通 HTTP 错误', () => {
  assert.equal(isRetryable({ code: 'NETWORK' }), true);
  assert.equal(isRetryable({ code: 'ECONNRESET' }), true);
  assert.equal(isRetryable(null), false);
  assert.equal(isRetryable({ status: 404 }), false);
});

test('redactSecret 脱敏令牌和 API Key', () => {
  const input = 'Authorization: Bearer sk-abcdefghijklmnop 和 apiKey=supersecret123';
  const result = redactSecret(input);

  assert.equal(result.includes('sk-abcdefghijklmnop'), false);
  assert.equal(result.includes('supersecret123'), false);
  assert.equal(result.includes('***'), true);
});

test('toAppError 保留原错误消息并应用回退错误码', () => {
  const error = toAppError(new Error('boom'), 'UNKNOWN');

  assert.ok(error instanceof AppError);
  assert.equal(error.name, 'AppError');
  assert.equal(error.message, 'boom');
  assert.equal(error.code, 'UNKNOWN');

  const emptyError = toAppError(null);
  assert.ok(emptyError instanceof AppError);
  assert.equal(emptyError.code, 'UNKNOWN');
});

test('AppError 设置名称、错误码和默认不可重试状态', () => {
  const error = new AppError({ code: 'VALIDATION', message: 'bad' });

  assert.equal(error.name, 'AppError');
  assert.equal(error.code, 'VALIDATION');
  assert.equal(error.retryable, false);
  assert.equal(ERROR_CODES.VALIDATION, 'VALIDATION');
});

test('parseCredentialsYaml 解析普通值和带引号的值', () => {
  assert.deepEqual(
    parseCredentialsYaml('KEY: value\nOTHER: "quoted"'),
    { KEY: 'value', OTHER: 'quoted' },
  );
});

test('parseCredentialsYaml 跳过注释和空行', () => {
  assert.deepEqual(parseCredentialsYaml('# c\n\nA: 1'), { A: '1' });
});

test('maskSecret 保留长秘密的首尾并完全遮蔽短秘密', () => {
  assert.equal(maskSecret('abcdefghij'), 'abcd…ij');
  assert.equal(maskSecret('short'), '***');
});

test('parseCordisConfig 解析 providers 中的 baseURL 和 apiKeyEnv', () => {
  const config = [
    'providers:',
    '  - name: local',
    '    baseURL: http://127.0.0.1:8080/v1',
    '    apiKeyEnv: LOCAL_API_KEY',
  ].join('\n');
  const entries = parseCordisConfig(config);

  assert.ok(Array.isArray(entries));
  assert.ok(entries.length >= 1);
  assert.equal(entries[0].baseURL, 'http://127.0.0.1:8080/v1');
  assert.equal(entries[0].apiKeyEnv, 'LOCAL_API_KEY');
});

test('parseCordisConfig 认得深层嵌套的 providers（真实配置是 6 格缩进）', () => {
  // 回归保护：旧实现只认 0/2 格缩进的块名，真实配置里 provider 嵌在
  // llm-pi-ai.config.providers.<name> 下，会把两个 provider 的 baseURL 串到一个块上。
  const config = [
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      awe:',
    '        displayName: awe',
    '        apiKeyEnv: AWE_API_KEY',
    '        baseURL: http://127.0.0.1:8790/v1',
    '        models:',
    '          - id: trae-cn/Doubao-Seed-2.1-Turbo',
    '            name: Seed-2.1-Turbo',
    '      opencode:',
    '        apiKeyEnv: OPENCODE_API_KEY',
    '        baseURL: https://opencode.ai/zen/go',
  ].join('\n');
  const entries = parseCordisConfig(config);

  assert.equal(entries.length, 2);
  assert.deepEqual(
    entries.map((e) => [e.key, e.baseURL, e.apiKeyEnv]),
    [
      ['awe', 'http://127.0.0.1:8790/v1', 'AWE_API_KEY'],
      ['opencode', 'https://opencode.ai/zen/go', 'OPENCODE_API_KEY'],
    ],
  );
  // 本地网关优先，不能被远端 provider 抢走
  assert.equal(pickGateway(entries).baseURL, 'http://127.0.0.1:8790/v1');
});

test('parseCordisConfig 忽略注释、空值块与重复地址', () => {
  const config = [
    '# 注释行不该影响解析',
    'providers:',
    '  local:',
    '    baseURL: http://127.0.0.1:8790/v1',
    '  mirror:',
    '    baseURL: http://127.0.0.1:8790/v1',
    '  empty:',
    '    displayName: 没有 baseURL 的块',
  ].join('\n');
  const entries = parseCordisConfig(config);

  assert.equal(entries.length, 1);
  assert.equal(entries[0].baseURL, 'http://127.0.0.1:8790/v1');
});

test('parseCordisConfig 保留直写 apiKey 字段', () => {
  const config = [
    'providers:',
    '  inline:',
    '    baseURL: http://127.0.0.1:9000/v1',
    '    apiKey: "sk-inline-secret"',
  ].join('\n');
  const entries = parseCordisConfig(config);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].apiKey, 'sk-inline-secret');
});

test('validatePlan 在规划阶段拦截危险 shell 命令', async () => {
  const { validatePlan } = await import('../lib/planner.js');
  assert.throws(
    () => validatePlan({
      task: 'bad shell',
      nodes: [{ id: 'SH', kind: 'shell', command: 'node -e "1"', prompt: 'run', deps: [] }],
    }, { pool: ['m/a'], maxNodes: 4 }),
    /shell 命令未通过安检/,
  );
  assert.throws(
    () => validatePlan({
      task: 'bad git',
      nodes: [{ id: 'SH', kind: 'shell', command: 'git -C log push', prompt: 'run', deps: [] }],
    }, { pool: ['m/a'], maxNodes: 4 }),
    /shell 命令未通过安检/,
  );
});

test('pickGateway 优先选择本地网关并处理空列表', () => {
  const entries = [
    { baseURL: 'http://remote:1' },
    { baseURL: 'http://127.0.0.1:8080/v1' },
  ];

  assert.equal(pickGateway(entries, { preferLocal: true }), entries[1]);
  assert.equal(pickGateway([], {}), null);
});

test('unquote 去除首尾空白和双引号', () => {
  assert.equal(unquote('  "abc"  '), 'abc');
});

test('safeId 拒绝不安全或超长标识并接受合法标识', () => {
  for (const value of ['../etc', 'a/b', '', null, 'a'.repeat(65)]) {
    assert.throws(
      () => safeId(value),
      (error) => error.code === 'VALIDATION',
    );
  }

  assert.equal(safeId('good-name_1.js'), 'good-name_1.js');
  assert.equal(SAFE_ID_RE.test('good-name_1.js'), true);
});

test('safeJoin 拼接安全路径并拒绝目录穿越', () => {
  assert.equal(safeJoin('/root', 'a', 'b'), path.resolve('/root/a/b'));

  assert.throws(
    () => safeJoin('/root', '..'),
    (error) => error.code === 'VALIDATION',
  );
  assert.throws(
    () => safeJoin('/root', 'a', '../..'),
    (error) => error.code === 'VALIDATION',
  );
});

test('atomicWriteJson 原子写入且 readJsonOrNull 完整读回', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-p0-'));

  try {
    await ensureDir(dir);
    const file = path.join(dir, 'x.json');
    const value = { a: 1, b: [2, 3] };

    await atomicWriteJson(file, value);
    assert.deepEqual(await readJsonOrNull(file), value);
    assert.deepEqual(await fs.readdir(dir), ['x.json']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('readJsonOrNull 对缺失文件返回 null，对非法 JSON 抛 PARSE', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-p0-'));

  try {
    assert.equal(await readJsonOrNull(path.join(dir, 'missing.json')), null);

    const invalidFile = path.join(dir, 'invalid.json');
    await fs.writeFile(invalidFile, '{bad json', 'utf8');

    await assert.rejects(
      readJsonOrNull(invalidFile),
      (error) => error.code === 'PARSE',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});